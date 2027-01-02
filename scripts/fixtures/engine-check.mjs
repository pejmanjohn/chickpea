// Executed only in the isolated Linux fixture. Keep the real HTTPS origins,
// driver arguments and process identities, including the Codex code-mode path.
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import slack from '../../src/agents/shared-prefix-tools.json' with { type: 'json' };
import picture from '../../tests/fixtures/codex/image-edit.json' with { type: 'json' };
import { COMPACTED } from '../../src/agents/rejected-tool.ts';
import { pinnedDeclaration } from '../../src/agents/pinned-tools.ts';
import { prepareExecution } from '../../src/sandbox/native/daemon.ts';
import { SETPRIV, verifyCli } from '../../src/sandbox/native/engine-bootstrap.ts';
import { engineEntry } from '../../src/sandbox/native/engine-registry.ts';
import { companion } from '../../src/sandbox/native/engine-policies.ts';
import { engineOutbound } from '../../src/sandbox/native/engine-outbound.ts';
import { authorizeEgress } from '../../src/sandbox/native/engine-grant.ts';
import { sourceGeneration } from '../../src/sandbox/native/engine-source-contract.ts';
import { startMcpBridge } from '../../src/sandbox/native/mcp-bridge.ts';
import { EngineTiming } from '../../src/sandbox/native/engine-timing.ts';

import { scopeOf, transport, workspaceSource } from '../../tests/fixtures/workspace-source.ts';
import { rehearseResponses, stream } from '../../tests/helpers/practice-responses.ts';
import catalog from '../../catalog/engines.json' with { type: 'json' };
import { intercept } from './engine-proxy.mjs';
import { explain, safe, unknownEvent } from './engine-refusal.mjs';
import { reply } from './claude-reply.mjs';

const certificates = new Map();
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const { host, cert } = JSON.parse(line);
  certificates.get(host).resolve(cert);
});
async function credentials(host) {
  if (!certificates.has(host)) {
    certificates.set(host, Promise.withResolvers());
    console.log('CONNECT ' + host);
  }
  const cert = await certificates.get(host).promise;
  if (!cert) throw new Error('Missing fixture certificate');
  return { key: readFileSync('/fixture/server.key'), cert };
}

const caFile = '/tmp/ca.pem';
copyFileSync('/fixture/ca.pem', caFile);
chmodSync(caFile, 0o444);
const tool = { name: 'lookup', description: 'Look up an order',
  inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] } };
// This is the shared Slack catalog pinned to the live renderer by shared-prefix.test.ts.
// The management segment exercises both normalization and Codex's 5 KB compaction.
const { interactive, streaming, management } = slack.segments;
const tools = [...slack.tools, ...interactive, ...streaming, ...management].map(pinned => ({
  ...pinnedDeclaration(pinned), async call() { throw new Error('Unexpected tool'); },
}));
const image = { mediaType: 'image/png', bytes: picture.body.images[0].image_url.split(',')[1] };
const droppedHeaders = new Set();
const answer = 'Complete';
const output = 'fixture-result-43';

class CheckFailure extends Error {}
let codexModel;

async function turn(engine, model, effort, mode, failures, restore) {
  const claude = engine === 'claude-code';
  const { binary, policy, provider, prefix } = companion[engine];
  const placeholder = prefix + 'a'.repeat(32);
  const calls = [];
  const timing = new EngineTiming();
  const signal = AbortSignal.timeout(30_000);
  let seq = 0, requests = 0, compactions = 0, visible = '';
  const fail = reason => failures.add(mode + ' ' + effort + ' ' + reason);
  const compact = mode === 'compact';
  const toolTurn = mode === 'tool' || mode === 'picture' || compact;
  const read = { ...tool, async callWithImages(args, callId) {
    if (args.order !== '43') fail('field order');
    calls.push({ name: tool.name, args, callId, output });
    return { output, images: mode === 'picture' ? [image] : [] };
  } };
  // Claude speaks MCP directly. Codex exposes an isolated dynamic tool. Mount
  // the same loopback MCP read behind that callback and retain its call ID.
  const reads = [...tools, claude ? read : { ...tool, async callWithImages(args, callId) {
    const bridge = await startMcpBridge([read], async () => {});
    try {
      const params = { name: tool.name, arguments: args, _meta: { 'claudecode/toolUseId': callId } };
      const response = await fetch(bridge.url, { method: 'POST', signal,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 1, params }) });
      const [text, ...images] = (await response.json()).result.content;
      return { output: text.text, images: images.map(item => ({ mediaType: item.mimeType, bytes: item.data })) };
    } finally { await bridge.close(); }
  } }];
  const source = await workspaceSource(claude ? 'anthropic' : 'openai');
  const connection = sourceGeneration(source);
  const grant = { version: 1, session: 'open', placeholder, source, generationDigest: connection, ...scopeOf(source),
    turn: { engine, installation: source.installationId, apiModel: model, connection, turnJobId: 'fixture' },
    ...policy.binding({ reads, effort }), permittedSeq: 0, spent: 0, spentSeq: 0 };
  const environment = recordDenied => ({ ...transport, CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60_000),
    ENGINE: { idFromString: String, get: () => ({
      async engineEgress(call) { return authorizeEgress(grant, call, Date.now(), 'fixture'); },
      recordDenied,
    }) } });
  let execution, stopping;
  async function providerReply(headers, input, init) {
    const request = new Request(input, init);
    if (request.method === 'GET') return Response.json({ models: [{ ...codexModel, slug: model }] });
    const body = await request.json();
    if (claude) {
      for (const name of headers.keys()) if (!request.headers.has(name)) droppedHeaders.add(safe(name));
      const mounted = new Map(body.tools.map(t => [t.name, t]));
      if (mounted.size !== reads.length) fail('field tools count');
      for (const { name, description, inputSchema } of reads) {
        const sent = mounted.get('mcp__chickpea__' + name);
        // Claude Code writes an ellipsis character as three dots, and changes nothing else.
        const expected = JSON.parse(JSON.stringify([description, inputSchema]).replaceAll('…', '...'));
        if (!isDeepStrictEqual([sent?.description, sent?.input_schema], expected)) fail('field tools ' + safe(name));
      }
    }
    const useTool = toolTurn && !requests;
    if (++requests !== seq) fail('permit');
    // Stop only after the gateway spent a permit, while the CLI is waiting for SSE.
    if (mode === 'stop') {
      stopping = execution.stop();
      await stopping;
    }
    // A tool result that fills the window makes the CLI summarize first. The
    // summary spends a permit, so the answer that follows needs its own.
    const summarizing = compact && requests === 2;
    if (summarizing && !JSON.stringify(body.messages.at(-1)).includes('<summary>')) fail('compaction missing');
    if (compact ? summarizing : restore || requests > 1) {
      const history = JSON.stringify(body.messages ?? body.input);
      if (mode === 'picture' && !history.includes(claude ? '"type":"image"' : '"type":"input_image"')) fail('field tool image');
      if (!history.includes(output) || !history.includes((restore ?? calls)[0].callId)) fail('field tool result');
    }
    if (!claude) return rehearseResponses(useTool ? 1 : 2, answer, { name: tool.name, order: '43' });
    let wire = '';
    await reply({ writeHead() {}, write(chunk) { wire += chunk; }, end() {} },
      { id: 'toolu_check', name: tool.name, args: { order: '43' } }, useTool ? undefined : summarizing ? '<summary>Order 43 was found.</summary>' : answer,
      undefined, model, name => 'mcp__chickpea__' + name, compact && useTool ? 990_000 : undefined);
    return stream(wire);
  }
  const proxy = await intercept(async (request, target) => {
    const outbound = engineOutbound({ now: Date.now, fetch: providerReply.bind(null, request.headers) });
    let refusal;
    const env = environment(async (_, line) => {
      if (!['local', 'models', 'forwarded'].includes(line.decision)) refusal = line.reason ?? line.decision;
    });
    const copy = request.clone();
    const response = await outbound(request, env, { engine, containerId: '0'.repeat(64) });
    if (refusal || ![200, 404].includes(response.status)) {
      const arrival = authorizeEgress(grant, { op: 'check', placeholder });
      const detail = await explain(policy, copy, { ...arrival, placeholder }, refusal, model, effort).catch(() => '');
      fail([safe(request.method), target, refusal ?? response.status, detail.startsWith('path ') ? '' : detail].join(' ').trim());
    }
    return response;
  }, fail, credentials);
  try {
    execution = await prepareExecution({
      home: '/tmp/home', uid: 1000, gid: 1000, binary, caFile, placeholder, timing, maxModelRequests: 4,
      sweep: () => true, signal, restore,
      // Linux reports the emulator as /proc/PID/exe on ARM. Wait for its
      // Codex command line and retain the driver's start-time and privilege checks.
      ...(!claude && process.arch === 'arm64' && { verify(pid) {
        return verifyCli(pid, path => {
          if (path === binary) return binary;
          const args = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
          if (args[0] === SETPRIV || args.at(-4) !== 'app-server') return '';
          return args.at(-5);
        }, undefined, binary);
      } }),
      spawn(command, args, options) {
        const child = spawn(command, args, { ...options, env: { ...options.env, ...proxy.env } });
        createInterface({ input: child.stdout }).on('line', line => {
          try {
            const frame = JSON.parse(line);
            const unknown = unknownEvent(engine, frame, !!stopping);
            if (unknown) fail('event ' + unknown);
          } catch { fail('invalid event'); }
        });
        return child;
      },
    }, engineEntry(engine));
    // As in EngineContainer.activate, the first permit precedes thread/start
    // so an unknown model can be discovered via the authorized models GET.
    grant.permittedSeq = 1;
    const text = await execution.execute({ reads, effort, model: provider + model, signal, onAnswerDelta: delta => { visible += delta; },
      instructions: 'Answer the question.', message: 'Check order 43.', rejectedTool: async (_, name) => { if (!compact || name !== COMPACTED) fail('unexpected tool'); else compactions++; } },
    async () => grant.permittedSeq = ++seq);
    if (mode === 'stop') fail('completed after stop');
    if (grant.report?.state !== 'final' || grant.spent !== requests) fail('usage');
    if (compact && visible !== answer) fail('summary shown');
    if (text !== answer || requests !== (compact ? 3 : toolTurn ? 2 : 1) || compactions !== (compact ? 1 : 0) || calls.length !== (toolTurn ? 1 : 0)) fail('turn result');
  } catch {
    if (stopping && await stopping && requests === 1) return calls;
    const span = timing.finishTrace()?.spans.find(s => s.reason);
    fail(span ? [span.phase, span.reason, span.method].filter(Boolean).join(' ') : 'driver');
  } finally {
    try { await execution?.stop(); }
    finally {
      try { await execution?.erase(); }
      finally { await proxy.close(); }
    }
  }
  return calls;
}

for (const engine of ['claude-code', 'codex']) {
  const { binary, version } = companion[engine];
  const failures = new Set();
  const { id, efforts } = catalog.engines[engine][0];
  try {
    mkdirSync(dirname(binary), { recursive: true });
    copyFileSync('/fixture/' + engine, binary);
    chmodSync(binary, 0o555);
    if (engine === 'codex') {
      // Give the synthetic provider a valid model row, even for an ID absent
      // from the bundled list. No refresh or sign-in is needed for this dump.
      const raw = execFileSync(binary, ['debug', 'models', '--bundled'], {
        stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8_000_000, timeout: 15_000, uid: 1000, gid: 1000,
        env: { HOME: '/tmp', PATH: '/usr/local/bin:/usr/bin:/bin' },
      });
      const { models } = JSON.parse(raw);
      codexModel = models.find(m => m.slug === id) ?? models[0];
      if (!codexModel) throw new CheckFailure('field models');
    }
    for (const effort of efforts) await turn(engine, id, effort, 'plain', failures);
    const calls = await turn(engine, id, 'medium', 'tool', failures);
    if (calls.length === 1) await turn(engine, id, 'medium', 'resume', failures, calls);
    else failures.add('resume missing tool result');
    for (const mode of ['picture', 'stop', ...(engine === 'claude-code' ? ['compact'] : [])]) await turn(engine, id, 'medium', mode, failures);
    await turn(engine, engine === 'codex' ? 'gpt-99.9-chickpea' : 'claude-opus-99-9', 'medium', 'unknown-model', failures);
  } catch (error) {
    failures.add(error instanceof CheckFailure ? error.message : 'fixture setup or cleanup failed');
  }
  const info = { engine, version, ...(engine === 'claude-code' && { droppedHeaders: [...droppedHeaders].sort() }) };
  if (failures.size) {
    console.error(JSON.stringify(info), [...failures].join('\n'));
    process.exitCode = 1;
  } else console.log(JSON.stringify({ ...info, efforts, tool: true, resume: true, picture: true, stop: true,
    ...(engine === 'claude-code' && { compact: true }), unknownModel: true }));
}
input.close();
