// Executed only in the isolated Linux x64 fixture. Keep the real HTTPS origins,
// driver arguments and process identities, including the Codex code-mode path.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { buffer } from 'node:stream/consumers';
import { prepareExecution } from '../../src/sandbox/native/daemon.ts';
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
import { explain, safe, unknownEvent } from './engine-refusal.mjs';
import { reply } from './claude-reply.mjs';

const caFile = '/tmp/ca.pem';
copyFileSync('/fixture/ca.pem', caFile);
chmodSync(caFile, 0o444);
const tool = { name: 'lookup', description: 'Look up an order',
  inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] } };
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
  let seq = 0, requests = 0;
  const fail = reason => failures.add(mode + ' ' + effort + ' ' + reason);
  const read = { ...tool, async call(args, callId) {
    if (args.order !== '43') fail('field order');
    calls.push({ name: tool.name, args, callId, output });
    return output;
  } };
  // Claude speaks MCP directly. Codex exposes an isolated dynamic tool. Mount
  // the same loopback MCP read behind that callback and retain its call ID.
  const reads = [claude ? read : { ...tool, async call(args, callId) {
    const bridge = await startMcpBridge([read], async () => {});
    try {
      const params = { name: tool.name, arguments: args, _meta: { 'claudecode/toolUseId': callId } };
      const response = await fetch(bridge.url, { method: 'POST', signal,
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 1, params }) });
      return (await response.json()).result.content[0].text;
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
  const outbound = engineOutbound({ now: Date.now, async fetch(input, init) {
    const request = new Request(input, init);
    if (request.method === 'GET') return Response.json({ models: [{ ...codexModel, slug: model }] });
    const body = await request.json();
    const useTool = mode === 'tool' && !requests;
    if (++requests !== seq) fail('permit');
    if (restore || requests > 1) {
      const history = JSON.stringify(body.messages ?? body.input);
      if (!history.includes(output) || !history.includes((restore ?? calls)[0].callId)) fail('field tool result');
    }
    if (!claude) return rehearseResponses(useTool ? 1 : 2, answer, { name: tool.name, order: '43' });
    let wire = '';
    await reply({ writeHead() {}, write(chunk) { wire += chunk; }, end() {} },
      { id: 'toolu_check', name: tool.name, args: { order: '43' } }, useTool ? undefined : answer,
      undefined, model, name => 'mcp__chickpea__' + name);
    return stream(wire);
  } });
  const server = createServer({ key: readFileSync('/fixture/server.key'), cert: readFileSync('/fixture/server.pem') },
    async (req, res) => {
      const path = safe(req.url.split('?')[0]);
      try {
        const body = await buffer(req);
        const request = new Request('https://' + req.headers.host + req.url, {
          method: req.method, headers: req.headers, ...(body.length && { body }),
        });
        let refusal;
        const env = environment(async (_, line) => {
          if (!['local', 'models', 'forwarded'].includes(line.decision)) refusal = line.reason ?? line.decision;
        });
        const copy = request.clone();
        const response = await outbound(request, env, { engine, containerId: '0'.repeat(64) });
        if (refusal || ![200, 404].includes(response.status)) {
          const arrival = authorizeEgress(grant, { op: 'check', placeholder });
          const detail = await explain(policy, copy, { ...arrival, placeholder }, refusal, model, effort);
          fail([safe(req.method), path, refusal ?? response.status, detail === 'path ' + path ? '' : detail].join(' ').trim());
        }
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch { fail('path ' + path); res.writeHead(500).end(); }
    });
  server.listen(443, '127.0.0.1');
  await once(server, 'listening');
  let execution;
  try {
    execution = await prepareExecution({
      home: '/tmp/home', uid: 1000, gid: 1000, binary, caFile, placeholder, timing, maxModelRequests: 3,
      sweep: () => true, verify: async () => {}, signal, restore,
      spawn(...args) {
        const child = spawn(...args);
        createInterface({ input: child.stdout }).on('line', line => {
          try {
            const unknown = unknownEvent(engine, JSON.parse(line));
            if (unknown) fail('event ' + unknown);
          } catch { fail('invalid event'); }
        });
        return child;
      },
    }, engineEntry(engine));
    // As in EngineContainer.activate, the first permit precedes thread/start
    // so an unknown model can be discovered via the authorized models GET.
    grant.permittedSeq = 1;
    const text = await execution.execute({ reads, effort, model: provider + model, signal,
      instructions: 'Answer the question.', message: 'Check order 43.', rejectedTool: async () => fail('unexpected tool') },
    async () => grant.permittedSeq = ++seq);
    if (grant.report?.state !== 'final' || grant.spent !== requests) fail('usage');
    if (text !== answer || requests !== (mode === 'tool' ? 2 : 1) || calls.length !== (mode === 'tool' ? 1 : 0)) fail('turn result');
  } catch {
    const span = timing.finishTrace()?.spans.find(s => s.reason);
    fail(span ? [span.phase, span.reason, span.method].filter(Boolean).join(' ') : 'driver');
  } finally {
    await execution?.stop();
    await execution?.erase();
    server.closeAllConnections();
    server.close();
  }
  return calls;
}

for (const engine of ['claude-code', 'codex']) {
  const { binary, version } = companion[engine];
  mkdirSync(dirname(binary), { recursive: true });
  copyFileSync('/fixture/' + engine, binary);
  chmodSync(binary, 0o555);
  const { id, efforts } = catalog.engines[engine][0];
  try {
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
    const failures = new Set();
    for (const effort of efforts) await turn(engine, id, effort, 'plain', failures);
    const calls = await turn(engine, id, 'medium', 'tool', failures);
    if (calls.length === 1) await turn(engine, id, 'medium', 'resume', failures, calls);
    else failures.add('resume missing tool result');
    await turn(engine, engine === 'codex' ? 'gpt-99.9-chickpea' : 'claude-opus-99-9', 'medium', 'unknown-model', failures);
    if (failures.size) throw new CheckFailure([...failures].join('\n'));
    console.log(JSON.stringify({ engine, version, efforts, tool: true, resume: true, unknownModel: true }));
  } catch (error) {
    console.error(engine, version, error instanceof CheckFailure ? error.message : 'fixture setup or cleanup failed');
    process.exitCode = 1;
  }
}
