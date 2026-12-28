import { CODEX_VERSION } from '../src/sandbox/native/engine-spec.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import { catalogDigest } from '../src/sandbox/native/codex-outbound.ts';
import type { EngineEgressCall } from '../src/sandbox/native/engine-contract.ts';
import { base, binding, body, endpoint, headers } from './fixtures/codex/request.ts';
import { scopeOf, transport, workspaceSource } from './fixtures/workspace-source.ts';

const list = base + 'codex/models?client_version=' + CODEX_VERSION;
const messages = 'https://api.anthropic.com/v1/messages?beta=true';
const auth = { authorization: 'Bearer sk-ant-oat01-cpe-' + '1'.repeat(32), 'anthropic-version': '2023-06-01' };
const json = (type: string) => JSON.stringify({ error: { type } });
const rows = [
  ['slow', 401], ['oversize', 401], ['text', 401], ['empty', 401], ['rate_limit_error', 401],
  ['server_error', 401], ['authentication_error', 401], ['usage_limit_reached', 401],
  ['permission_error', 403], ['rate_limit_error', 429], ['usage_limit_reached', 429], ['server_error', 500],
] as const;

for (const path of ['Claude', 'Codex', 'catalog']) {
  for (const [kind, status] of rows) test(path + ' challenge ' + status + ' ' + kind, async t => {
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'log', () => {});
    const claude = path === 'Claude', catalog = path === 'catalog';
    const source = await workspaceSource(claude ? 'anthropic' : 'openai');
    const calls: EngineEgressCall[] = [];
    const content = json(claude ? 'authentication_error' : 'usage_limit_reached');
    const send = engineOutbound({ now: Date.now, async fetch() {
      const slow = () => new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(content)); } });
      return new Response(kind === 'slow' ? slow() : kind === 'oversize' ? content.padEnd(16385)
        : kind === 'text' ? 'upstream' : kind === 'empty' ? null : json(kind), { status,
          headers: status === 429 ? { 'anthropic-ratelimit-unified-status': 'rejected',
            'anthropic-ratelimit-unified-representative-claim': 'five_hour', 'anthropic-ratelimit-unified-reset': '1900000000' } : {},
        });
    } });
    const request = new Request(catalog ? list : claude ? messages : endpoint, {
      headers: claude ? auth : headers, method: catalog ? 'GET' : 'POST',
      body: catalog ? null : JSON.stringify(claude ? { model: 'fixture', stream: true, max_tokens: 100 } : body),
    });
    const reply = await send(request, {
      ...transport, CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60000),
      ENGINE: { idFromString: String, get: () => ({ async engineEgress(call: EngineEgressCall) {
        calls.push(call);
        return { allow: true, seq: 1, ...scopeOf(source),
          ...(call.op === 'models' ? { source, listEpoch: crypto.randomUUID() } : {}),
          ...(call.op === 'spend' ? { source } : {}),
          ...(!claude && { binding: { model: binding.model, effort: binding.effort, digest: catalogDigest(binding.tools) } }) };
      } }) },
    }, { containerId: 'a'.repeat(64), engine: claude ? 'claude-code' : 'codex' });
    assert.equal(reply.status, status);
    const renewal = !claude && status === 401 && kind !== 'usage_limit_reached';
    const rejected = claude && status === 401 && kind === 'authentication_error';
    const limited = status === 429 && kind === (claude ? 'rate_limit_error' : 'usage_limit_reached');
    assert.deepEqual(calls.map(call => call.op), catalog ? ['check', 'models', ...(renewal ? ['listRenewal'] : [])] :
      ['check', 'spend', ...(!claude || rejected || limited ? ['report'] : [])]);
    const receipt = calls.at(-1)!;
    if (receipt.op === 'report') assert.deepEqual(receipt.report.refusal,
      renewal || rejected ? { v: 1, kind: renewal ? 'renew' : 'rejected', id: source.bindingDigest } :
        limited ? { v: 1, kind: 'plan_limit' } : undefined);
    if (catalog && renewal) { assert.equal(receipt.op, 'listRenewal'); assert.equal(receipt.bindingDigest, source.bindingDigest); }
  });
}

for (const when of ['aborted', 'abort on check', 'late on check']) test('count the POST before refusing ' + when, async t => {
  t.mock.method(console, 'log', () => {});
  const source = await workspaceSource('openai');
  const controller = new AbortController();
  if (when === 'aborted') controller.abort();
  const request = new Request(endpoint, { headers, method: 'POST', body: JSON.stringify(body), signal: controller.signal });
  const until = Date.now() + 60000;
  const calls: string[] = [];
  let reads = 0, sends = 0;
  const send = engineOutbound({ now: Date.now, async fetch() { sends++; return new Response(); } });
  const result = await send(request, {
    get CHICKPEA_ENGINE_TRANSPORT_KEY() { reads++; return transport.CHICKPEA_ENGINE_TRANSPORT_KEY; },
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(until),
    ENGINE: { idFromString: String, get: () => ({ async engineEgress(call: EngineEgressCall) {
      calls.push(call.op);
      if (call.op === 'check') {
        if (when === 'late on check') t.mock.method(Date, 'now', () => until);
        else controller.abort();
      }
      return { allow: true, seq: 1, ...scopeOf(source), ...(call.op === 'spend' && { source }),
        binding: { model: binding.model, effort: binding.effort, digest: catalogDigest(binding.tools) } };
    } }) },
  }, { containerId: 'a'.repeat(64), engine: 'codex' });
  assert.equal(result.status, 520);
  assert.deepEqual(calls, ['check', 'spend', 'report']);
  assert.deepEqual([reads, sends], [0, 0]);
});

for (const path of ['model', 'catalog']) test('the link relays one ' + path + ' challenge as renewal only', async () => {
  const { connectEngine } = await import('../src/sandbox/native/engine-connection.ts');
  const { engineSandboxId } = await import('../src/sandbox/native/engine-config.ts');
  const { jobFor, turn } = await import('./fixtures/engine-container.ts');
  const source = await workspaceSource('openai');
  const id = source.bindingDigest, ids: string[] = [];
  const report = { seq: 1, responseId: '', state: 'unknown', refusal: { v: 1, kind: 'renew', id },
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const env = {
    ENGINE: { idFromName: String, get: () => ({ async engineLink() {
      return { ok: true, ...(path === 'catalog' ? { listRenewal: id } : { report }) };
    } }) },
    TAG_STATE: { getByName: () => ({
      async engineRenew(value: string) { ids.push(value); return { ok: true, value: true }; },
      async engineRejected() { return assert.fail('unexpected retirement'); },
    }) },
  };
  const link = connectEngine(env, engineSandboxId(turn.turnJobId));
  const first = { ...jobFor(), harness: 'codex', fundingId: 'openai/', model: 'openai/' + binding.model };
  const call = { op: 'release' as const, turn: { ...turn, engine: 'codex' as const, apiModel: binding.model },
    first, opened: [first.submissionId] };
  assert.ok((await link.engineLink(call)).ok);
  assert.ok((await link.engineLink(call)).ok);
  assert.deepEqual(ids, [id]);
});
