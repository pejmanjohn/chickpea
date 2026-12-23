import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// @ts-expect-error Docker probe helper.
import { providerCheck } from '../scripts/fixtures/coding-workers/managed-provider.mjs';

const request = {
  model: 'gpt-5.4', store: false, stream: true, max_output_tokens: 4096,
  tools: [{ type: 'function', name: 'read_1_lookup_order' }], input: [{}, {}, {}, {}],
};
const encode = (body: unknown) => new TextEncoder().encode(JSON.stringify(body));

test('the provider comparison reserves before transport and never recycles a lost response', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'practice-budget-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const fake = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(init.redirect, 'error');
    assert.ok(readdirSync(directory).length > 0);
    throw new Error('lost reply');
  });
  t.mock.property(process, 'env', { ...process.env });
  const open = () => {
    process.env.OPENAI_API_KEY = 'synthetic';
    return providerCheck(['--live', directory]);
  };
  const first = open();
  assert.equal(process.env.OPENAI_API_KEY, undefined);
  for (const change of [{ max_output_tokens: 4097 }, { model: 'other' }, { store: true },
    { tools: [{ type: 'web_search' }] }, { input: ['x'.repeat(16 * 1024), {}, {}, {}] }]) {
    await assert.rejects(first.provider('test', encode({ ...request, ...change })));
  }
  assert.equal(fake.mock.callCount(), 0);
  assert.deepEqual(readdirSync(directory), []);
  await assert.rejects(first.provider('test', encode(request)), /lost reply/);
  await assert.rejects(first.provider('test', encode(request)), /fresh request ID/);
  await assert.rejects(first.provider('test-2', encode(request)), /original order read/);
  for (let i = 2; i <= 4; i++) await assert.rejects(open().provider('test', encode(request)), /lost reply/);
  await assert.rejects(open().provider('test', encode(request)), /budget exhausted/);
  assert.equal(fake.mock.callCount(), 4);
  assert.deepEqual(readdirSync(directory).sort(), ['call-1', 'call-2', 'call-3', 'call-4']);
});

test('the capped provider check can only send one request for 16 output tokens', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'practice-cutoff-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  t.mock.property(process, 'env', { ...process.env, OPENAI_API_KEY: 'synthetic' });
  const fake = t.mock.method(globalThis, 'fetch', async () => { throw new Error('lost reply'); });
  const check = providerCheck(['--cutoff', '--live', directory]);
  await assert.rejects(check.provider('test', encode(request)));
  assert.equal(fake.mock.callCount(), 0);
  const capped = encode({ ...request, max_output_tokens: 16 });
  await assert.rejects(check.provider('test', capped), /lost reply/);
  await assert.rejects(check.provider('test-2', capped), /limit reached/);
  assert.equal(fake.mock.callCount(), 1);
  assert.deepEqual(readdirSync(directory), ['call-1']);
});
