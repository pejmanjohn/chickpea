import { transport } from './fixtures/workspace-source.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Model } from '@earendil-works/pi-ai';
import { thinkingBudgetForLevel } from '@earendil-works/pi-ai/api/simple-options';
import { ANTHROPIC_MODELS } from '@earendil-works/pi-ai/providers/anthropic.models';
import * as v from 'valibot';

import { summaryTurn } from '../src/agents/engine-compaction.ts';
import { engineSettings } from '../src/agents/engine-settings.ts';
import { commandDigests, submissionDigests } from '../src/agents/submission-digest.ts';
import { MODEL_EFFORTS, type ModelEffort } from '../src/config/model-effort.ts';
import { listBundledCatalogModels } from '../src/model-catalog/bundled.ts';
import { resolveActiveCatalogRoute } from '../src/model-catalog/catalog.ts';
import { engineLinkCall, type EngineEgressCall, type EngineGrant } from '../src/sandbox/native/engine-contract.ts';
import { authorizeEgress, launchGrant } from '../src/sandbox/native/engine-grant.ts';
import { engineOutbound } from '../src/sandbox/native/engine-outbound.ts';
import { scopedCall, jobFor, startCommand, turn } from './fixtures/engine-container.ts';

const lane = 'anthropic_api_key';
const ids = new Set([...Object.keys(ANTHROPIC_MODELS), ...listBundledCatalogModels(lane).map(model => model.id)]);
const fixture = JSON.parse(readFileSync(new URL('./fixtures/claude-code/h0-messages-request.json', import.meta.url), 'utf8'));

function launch(apiModel: string, effort?: ModelEffort) {
  const job = { ...jobFor(), model: 'anthropic/' + apiModel };
  const settings = engineSettings({ model: job.model, ...(effort && { effort }) }, 'claude-code');
  const command = { ...startCommand, turn: { ...startCommand.turn, ...settings } };
  const call = v.parse(engineLinkCall, scopedCall({ op: 'claim', turn: { ...turn, apiModel }, request: { job, command } }));
  assert.equal(call.op, 'claim');
  const grant = launchGrant(call, 'fixture', job.expiresAt);
  assert.ok(typeof grant === 'object');
  grant.permittedSeq = 1;
  return { grant, settings };
}

async function check(original: EngineGrant, fields: object, allowed: boolean) {
  const grant = structuredClone(original);
  const model = grant.turn.apiModel;
  const label = JSON.stringify({ model, fields, bound: grant.claude });
  let reads = 0;
  let forwards = 0;
  const env = {
    ENGINE: { idFromString: (id: string) => id, get: () => ({
      engineEgress: async (call: EngineEgressCall) => authorizeEgress(grant, call),
    }) },
    CHICKPEA_ENGINE_UNTIL: String(grant.expiresAt), CHICKPEA_TENANCY: 'standalone',
    get CHICKPEA_ENGINE_TRANSPORT_KEY() { reads++; return transport.CHICKPEA_ENGINE_TRANSPORT_KEY; },
  };
  const handler = engineOutbound({ now: Date.now, async fetch(_url, init) {
    assert.equal(grant.spent, 1);
    assert.equal(JSON.parse(String(init?.body)).max_tokens, grant.claude!.maxOutputTokens);
    forwards++;
    return new Response(null);
  } });
  const response = await handler(new Request('https://api.anthropic.com' + fixture.url, {
    method: 'POST', headers: { ...fixture.headers, authorization: 'Bearer ' + grant.placeholder },
    body: JSON.stringify({ model, stream: true, max_tokens: 256_000, messages: [], ...fields }),
  }), env, { containerId: 'a'.repeat(64) });
  const n = Number(allowed);
  assert.deepEqual([response.status, grant.spent, reads, forwards], [allowed ? 200 : 520, n, n, n], label);
}

test('each native and bundled Claude route binds and enforces its catalog thinking mode at every effort', async t => {
  t.mock.method(console, 'log', () => {});
  const unknown = 'claude-catalog-unknown';
  assert.ok(!ids.has(unknown));
  const modes = new Set<boolean>();
  assert.throws(() => launch(unknown), /unavailable/);
  for (const id of ids) {
    const model = resolveActiveCatalogRoute('anthropic/' + id, lane)?.model as Model<'anthropic-messages'> | undefined;
    assert.ok(model, id);
    const adaptive = model?.compat?.forceAdaptiveThinking === true;
    if (model) modes.add(adaptive);
    for (const saved of [undefined, ...MODEL_EFFORTS]) {
      const { settings, grant } = launch(id, saved);
      const budget = thinkingBudgetForLevel(saved ?? 'medium');
      const requested = saved ?? 'medium';
      const effort: ModelEffort = (requested === 'xhigh' || requested === 'max') && !model?.thinkingLevelMap?.[requested] ? 'high' : requested;
      assert.deepEqual(settings, {
        effort, maxOutputTokens: Math.min(model?.maxTokens ?? 128_000, 128_000),
        ...(adaptive ? {} : { maxThinkingTokens: budget }),
      }, id);
      assert.deepEqual(grant.claude, settings, id);
      const different = settings.effort === 'low' ? 'high' : 'low';
      // The client may know a model is adaptive before the installation catalog does.
      for (const thinking of [{ type: 'adaptive' }, { type: 'enabled', budget_tokens: budget }]) {
        await check(grant, { output_config: { effort: settings.effort }, thinking }, true);
        await check(grant, { output_config: { effort: different }, thinking }, false);
      }
      await check(grant, { thinking: { type: 'enabled', budget_tokens: budget } }, !adaptive);
      await check(grant, { thinking: { type: 'adaptive' } }, false);
    }
  }
  assert.equal(modes.size, 2);
});

test('only a budgeted grant tolerates absent effort and it rejects excess or unbounded thinking before spend', async t => {
  t.mock.method(console, 'log', () => {});
  const { grant } = launch('claude-haiku-4-5', 'low');
  const cap = thinkingBudgetForLevel('low');
  const old = structuredClone(grant);
  delete old.claude!.maxThinkingTokens;
  await check(old, {}, false);
  await check(old, { output_config: { effort: 'low' } }, true);
  await check(grant, {}, true);
  await check(grant, { thinking: { type: 'disabled' } }, true);
  await check(grant, { thinking: { type: 'enabled', budget_tokens: cap - 1 } }, true);
  await check(grant, { messages: [{ role: 'system', output_config: { effort: 'high' } }] }, false);
  await check(grant, { output_config: { effort: 'high' }, messages: [{ role: 'system', output_config: { effort: 'low' } }] }, false);
  const adaptive = { type: 'adaptive' };
  await check(grant, { thinking: adaptive, messages: [{ role: 'system', output_config: { effort: 'low' } }] }, true);
  await check(grant, { thinking: adaptive, messages: [{ role: 'system', output_config: { effort: 'high' } }] }, false);
  for (const thinking of [null, {}, { type: 'enabled' },
    ...[cap + 1, 0, -1, 1.5, String(cap)].map(budget_tokens => ({ type: 'enabled', budget_tokens }))]) {
    await check(grant, { output_config: { effort: 'low' }, thinking }, false);
  }
});

test('a predicted Claude budget must match the actual start before attachment', () => {
  const job = { ...jobFor(), model: 'anthropic/claude-catalog-unknown' };
  const { instructions, reads: tools, message: user } = startCommand.turn;
  const settings = { effort: 'low' as const, maxOutputTokens: 64_000, maxThinkingTokens: thinkingBudgetForLevel('low') };
  const predicted = submissionDigests({ instructions, tools, user, signals: { harness: job.harness, model: job.model, ...settings } });
  const actual = (maxThinkingTokens: number) => commandDigests(job, {
    kind: 'start', turn: { ...startCommand.turn, ...settings, maxThinkingTokens },
  });
  assert.deepEqual(actual(settings.maxThinkingTokens), predicted);
  assert.notEqual(actual(settings.maxThinkingTokens + 1).signals, predicted.signals);
});

test('a summary launch keeps its answer room above the thinking budget', () => {
  for (const effort of ['low', 'medium', 'high'] as const) {
    const budgeted = engineSettings({ model: 'anthropic/claude-haiku-4-5', effort }, 'claude-code');
    assert.ok(budgeted.maxThinkingTokens, effort);
    for (const room of [10_000, 16_000]) {
      const turn = summaryTurn('', '', budgeted, room);
      assert.equal(turn.maxThinkingTokens, budgeted.maxThinkingTokens);
      assert.equal(turn.maxOutputTokens! - turn.maxThinkingTokens!, room, effort);
    }
  }
  const adaptive = engineSettings({ model: 'anthropic/claude-sonnet-5-5', effort: 'high' }, 'claude-code');
  assert.equal(adaptive.maxThinkingTokens, undefined);
  assert.equal(summaryTurn('', '', adaptive, 10_000).maxOutputTokens, 10_000);
});
