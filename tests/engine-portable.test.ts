import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import ts from 'typescript';

import { prepareExecution } from '../src/sandbox/native/daemon.ts';
import type { EngineEgressCall } from '../src/sandbox/native/engine-contract.ts';
import type { EngineDriver } from '../src/sandbox/native/engine-driver.ts';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import { companion } from '../src/sandbox/native/engine-policies.ts';
import { modelRequest, type OutboundPolicy } from '../src/sandbox/native/engine-policy.ts';
import { engineEntry } from '../src/sandbox/native/engine-registry.ts';
import { engineIds, registerHarnesses, type EngineSpec } from '../src/sandbox/native/engine-spec.ts';

test('a registered third harness prepares, claims, spends once and reports a model answer', async t => {
  const spec: EngineSpec = {
    pattern: /^fixture\/model$/, provider: 'fixture/', lane: 'fixture', api: 'test',
    reserved: /^reserved$/, binary: 'fixture', version: '1', prefix: 'test-', placeholder: 'fixture',
    fixedTools: false, pictures: false, explicitPayer: false, hosted: false, modelList: false, failureTelemetry: undefined,
  };
  const placeholder = spec.prefix + 'a'.repeat(32);
  const url = 'https://model.invalid/generate';
  const order: string[] = [];
  const usage = { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 };
  const policy: OutboundPolicy = {
    path: () => 'generate',
    identify(request) {
      if (request.method !== 'POST' || request.url !== url || request.headers.get('authorization') !== placeholder) return;
      return { placeholder, local: false, async validate() {
        const body = await request.text();
        return modelRequest('model', () => {
          order.push('open');
          return 'fixture';
        }, token => [url, { method: 'POST', body, headers: { authorization: token } }]);
      } };
    },
    allowsSpend: () => true,
    responseHeaders: () => new Headers(),
    async refusal() { throw new Error('unexpected refusal'); },
    scan(report) {
      return new TransformStream({ async transform(bytes, controller) {
        await report({ state: 'final', responseId: 'response', usage });
        controller.enqueue(bytes);
      } });
    },
  };
  const calls: EngineEgressCall[] = [];
  const env = {
    CHICKPEA_TENANCY: 'standalone', CHICKPEA_ENGINE_UNTIL: String(Date.now() + 60000),
    ENGINE: { idFromString: String, get: () => ({ async engineEgress(call: EngineEgressCall) {
      order.push(call.op);
      calls.push(call);
      return { allow: true, seq: 1 };
    } }) },
  };
  const driver: EngineDriver<'fixture'> = {
    id: 'fixture',
    async prepare(launch) {
      order.push('prepare');
      return {
        state: 'parked', async verifyParked() { return 1; }, async dispose() {},
        claim(turn) {
          order.push('claim');
          const result = turn.requestPermit().then(async () => {
            const response = await send(new Request(url, {
              method: 'POST', headers: { authorization: launch.placeholder }, body: turn.message,
            }), env, { engine: 'fixture', containerId: '0'.repeat(64) });
            return response.text();
          });
          return { result, async stop() { return true; }, async erase() {}, retool() {} };
        },
      };
    },
  };
  // Add one registration to both isolated runtime views.
  const extra = registerHarnesses({ fixture: spec }, { fixture: { driver, policy } });
  const drivers = Object.fromEntries(engineIds.map(id => [id, engineEntry(id)]));
  const entry = engineEntry('fixture', { ...drivers, ...extra });
  t.mock.method(console, 'log', () => {});
  const send = engineOutbound({ now: () => 0, async fetch(input, init) {
    order.push('send');
    const request = new Request(input, init);
    assert.equal(request.url, url);
    assert.equal(request.headers.get('authorization'), 'fixture');
    assert.equal(await request.text(), 'question');
    return new Response('answer');
  } }, { ...companion, ...extra });
  const execution = await prepareExecution({
    binary: entry.binary, placeholder, maxModelRequests: 1, uid: 1, gid: 1, home: 'fixture', caFile: 'fixture', sweep: () => true,
  }, entry);
  const result = await execution.execute({
    model: spec.provider + 'model', reads: [], instructions: '', message: 'question', effort: undefined,
    signal: new AbortController().signal,
  }, async () => { order.push('permit'); return 1; });
  assert.equal(result, 'answer');
  assert.deepEqual(order, ['prepare', 'claim', 'permit', 'check', 'spend', 'open', 'send', 'report']);
  assert.deepEqual(calls, [
    { op: 'check', placeholder },
    { op: 'spend', placeholder, model: 'model', seq: 1 },
    { op: 'report', placeholder, report: { state: 'final', responseId: 'response', seq: 1, usage } },
  ]);
  await execution.erase();
});

// The registries are the composition roots. Everything they dispatch to lives
// in a vendor module. A protocol name is allowed only where peers speak it.
const registries = new Set(['engine-spec.ts', 'engine-policies.ts', 'engine-registry.ts', 'engine-payments.ts', 'engine-telemetry.ts']);
const consent = ['acceptsCodexMember', 'acceptsCodexOperator'];
const bindings = ['CHICKPEA_CODEX_OPERATOR_PAYS_IF_UNCONNECTED', 'NATIVE_ENGINE_CODEX_AUTH', 'NATIVE_ENGINE_CLAUDE_TOKEN'];
const wire = new Map<string, string[]>([
  ['daemon-protocol.ts', ['CODEX_IMAGE_BYTES_HEADER', 'x-chickpea-codex-image-bytes']],
  ['daemon.ts', ['CODEX_IMAGE_BYTES_HEADER']],
  ['engine-connection.ts', ['codexMemberReady', 'codexOperator']],
  ['engine-container.ts', ['CODEX_IMAGE_BYTES_HEADER', 'codex_images', 'codexOperator', 'acceptsCodexMember']],
  ['engine-contract.ts', ['claude-code', 'codex', 'claude', 'codexMemberReady', 'codexOperator', ...consent]],
  ['engine-grant.ts', ['claude', 'codexOperator', ...consent]],
  ['engine-host.ts', ['codexMemberReady']],
  ['engine-link-budget.ts', ['requiresCodexOperator']],
  ['engine-policy.ts', ['claude', ...bindings, ...consent]],
  ['engine-pool.ts', ['codexMedia']],
  ['engine-spare.ts', ['codexMedia', 'codexOperator']],
  ['engine-worker.ts', ['codexMemberReady', ...bindings]],
]);

test('shared engine code names vendors only at existing protocol fields', () => {
  const root = new URL('../src/sandbox/native/', import.meta.url);
  const findings: string[] = [];
  for (const file of readdirSync(root)) {
    if (registries.has(file) || !/^(engine-.*|daemon(-protocol)?|practice-worker|thread-history)\.ts$/.test(file)) continue;
    const source = ts.createSourceFile(file, readFileSync(new URL(file, root), 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isRegularExpressionLiteral(node)) {
        const value = node.text;
        if (/claude|anthropic|codex|openai|chatgpt/i.test(value) && !wire.get(file)?.includes(value)) {
          findings.push(file + ' ' + value);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual(findings, []);
});
