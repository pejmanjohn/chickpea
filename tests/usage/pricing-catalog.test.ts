import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openStateDb } from '../../src/state/node-state-db.ts';
import { UsageStoreLogic } from '../../src/usage/store.ts';
import {
  installReleasePriceCatalogs,
  priceCatalogFor,
  RELEASE_PRICE_CATALOGS,
} from '../../src/usage/pricing/catalog.ts';
import { PRICE_CATALOGS_2026_10_07 } from '../../src/usage/pricing/catalogs/2026-10-07.ts';
import { PRICE_CATALOGS_2026_10_07_OPENROUTER_MAKERS } from '../../src/usage/pricing/catalogs/2026-10-07-openrouter-makers.ts';
import { PRICE_CATALOGS_2026_10_24 } from '../../src/usage/pricing/catalogs/2026-10-24.ts';
import { PRICE_CATALOGS_2026_11_05 } from '../../src/usage/pricing/catalogs/2026-11-05.ts';
import { PRICE_CATALOGS_2026_11_06_GEMINI } from '../../src/usage/pricing/catalogs/2026-11-06-gemini.ts';
import { PRICE_CATALOGS_2026_12_29_GEMINI } from '../../src/usage/pricing/catalogs/2026-12-29-gemini.ts';
import type { ImagePriceRate, TokenPriceRate, UsagePriceVersion } from '../../src/usage/pricing/types.ts';

/** The catalog without versions `npm run prices:review -- --write` adds; tests/price-review.test.ts covers those. */
const HAND_WRITTEN = RELEASE_PRICE_CATALOGS.filter(({ id }) => !/_\d{4}-\d{2}-\d{2}-review$/.test(id));

const EARLIER_RELEASES = HAND_WRITTEN.filter((version) =>
  ![
    ...PRICE_CATALOGS_2026_10_07,
    ...PRICE_CATALOGS_2026_10_07_OPENROUTER_MAKERS,
    ...PRICE_CATALOGS_2026_10_24,
    ...PRICE_CATALOGS_2026_11_05,
    ...PRICE_CATALOGS_2026_11_06_GEMINI,
    ...PRICE_CATALOGS_2026_12_29_GEMINI,
  ].includes(version));

function tokenRate(version: UsagePriceVersion): TokenPriceRate {
  const rate = version.rates[0];
  assert.equal(rate?.basis, 'standard_input_output', version.id);
  return rate as TokenPriceRate;
}

function imageRate(version: UsagePriceVersion): ImagePriceRate {
  const rate = version.rates[0];
  assert.equal(rate?.basis, 'image_tokens', version.id);
  return rate as ImagePriceRate;
}

test('release catalog contains only fixture-proven priced routes with immutable provenance', () => {
  assert.deepEqual(
    EARLIER_RELEASES.map((version) => version.providerId),
    [
      'anthropic',
      'openai',
      'openrouter',
      'cloudflare-workers-ai',
      'cloudflare',
      'cloudflare',
      'cloudflare-workers-ai',
      'cloudflare',
      'cloudflare-workers-ai',
      'cloudflare',
      'cloudflare-workers-ai',
      'anthropic',
      'anthropic',
      'anthropic',
      'anthropic',
      'openai',
      'openrouter',
    ],
  );
  for (const version of RELEASE_PRICE_CATALOGS) {
    assert.match(version.contentHash, /^[a-f0-9]{64}$/);
    assert.match(version.sourceUrl, /^https:\/\//);
    assert.equal(version.currency, 'USD');
    assert.ok(version.reviewDueAt > version.reviewedAt);
    assert.equal(version.rates.length, 1);
  }
  for (const version of EARLIER_RELEASES) tokenRate(version);
  const workersPrices = EARLIER_RELEASES
    .filter((version) => ['cloudflare-workers-ai', 'cloudflare'].includes(version.providerId))
    .map(tokenRate);
  assert.equal(workersPrices.length, 8);
  assert.deepEqual(
    workersPrices.map((rate) => [
      rate?.modelId,
      rate?.inputMicrosPerUnit,
      rate?.outputMicrosPerUnit,
      rate?.cacheReadMicrosPerUnit ?? null,
    ]),
    [
      ['@cf/zai-org/glm-5.2', 1_400_000, 4_400_000, null],
      ['@cf/zai-org/glm-5.2', 1_400_000, 4_400_000, null],
      ['@cf/zai-org/glm-5.2', 1_400_000, 4_400_000, 260_000],
      ['@cf/zai-org/glm-5.2', 1_400_000, 4_400_000, 260_000],
      ['@cf/zai-org/glm-5.3-flash', 150_000, 500_000, 30_000],
      ['@cf/zai-org/glm-5.3-flash', 150_000, 500_000, 30_000],
      ['@cf/zai-org/glm-4.7-flash', 60_000, 400_000, null],
      ['@cf/zai-org/glm-4.7-flash', 60_000, 400_000, null],
    ],
  );
  assert.deepEqual(
    EARLIER_RELEASES
      .filter((version) => version.providerId === 'anthropic')
      .map((version) => [
        version.id,
        version.effectiveFrom,
        tokenRate(version).modelId,
        tokenRate(version).inputMicrosPerUnit,
        tokenRate(version).outputMicrosPerUnit,
        tokenRate(version).cacheReadMicrosPerUnit ?? null,
        tokenRate(version).cacheWriteMicrosPerUnit ?? null,
      ]),
    [
      ['anthropic_2026-07-28', Date.UTC(2026, 6, 28), 'claude-haiku-4-5', 1_000_000, 5_000_000, null, null],
      ['anthropic-cache_2026-10-04', Date.UTC(2026, 9, 4), 'claude-haiku-4-5', 1_000_000, 5_000_000, 100_000, 1_250_000],
      ['anthropic-sonnet-5-5_2026-10-06', Date.UTC(2026, 9, 6), 'claude-sonnet-5-5', 2_000_000, 10_000_000, 200_000, 2_500_000],
      ['anthropic-sonnet-5_2026-10-06', Date.UTC(2026, 9, 6), 'claude-sonnet-5', 2_000_000, 10_000_000, 200_000, 2_500_000],
      ['anthropic-haiku-4-5_2026-10-06', Date.UTC(2026, 9, 6), 'claude-haiku-4-5', 1_000_000, 5_000_000, 100_000, 1_250_000],
    ],
  );
  assert.deepEqual(
    EARLIER_RELEASES
      .filter((version) => ['openai', 'openrouter'].includes(version.providerId))
      .map((version) => [
        version.id,
        version.reviewDueAt,
        tokenRate(version).modelId,
        tokenRate(version).inputMicrosPerUnit,
        tokenRate(version).outputMicrosPerUnit,
      ]),
    [
      ['openai_2026-07-28', Date.UTC(2026, 9, 26), 'gpt-4.1-mini', 400_000, 1_600_000],
      ['openrouter_2026-07-28', Date.UTC(2026, 9, 26), 'openai/gpt-4.1', 2_000_000, 8_000_000],
      ['openai_2026-10-06', Date.UTC(2027, 0, 4), 'gpt-4.1-mini', 400_000, 1_600_000],
      ['openrouter_2026-10-06', Date.UTC(2027, 0, 4), 'openai/gpt-4.1', 2_000_000, 8_000_000],
    ],
  );
});

test('the 2026-10-07 catalog copies each page\'s list price, cache rates, and long-context tier', () => {
  const anthropic = 'https://platform.claude.com/docs/en/about-claude/pricing';
  const openaiModel = (id: string) => `https://developers.openai.com/api/docs/models/${id}`;
  const tokenPrices = PRICE_CATALOGS_2026_10_07
    .filter((version) => version.rates[0]?.basis === 'standard_input_output')
    .map((version) => {
      const rate = tokenRate(version);
      return [
        version.id,
        version.sourceUrl,
        rate.modelAliases.join(' '),
        rate.inputMicrosPerUnit,
        rate.outputMicrosPerUnit,
        rate.cacheReadMicrosPerUnit ?? null,
        rate.cacheWriteMicrosPerUnit ?? null,
        rate.cacheWrite1hMicrosPerUnit ?? null,
        rate.longContext
          ? [
            rate.longContext.fromPromptTokens,
            rate.longContext.inputMicrosPerUnit,
            rate.longContext.outputMicrosPerUnit,
            rate.longContext.cacheReadMicrosPerUnit,
            rate.longContext.cacheWriteMicrosPerUnit,
          ]
          : null,
      ];
    });
  assert.deepEqual(tokenPrices, [
    ['anthropic-fable-5-1_2026-10-07', anthropic, 'claude-fable-5-1', 10_000_000, 50_000_000, 250_000, 12_500_000, 20_000_000, null],
    ['anthropic-fable-5_2026-10-07', anthropic, 'claude-fable-5', 10_000_000, 50_000_000, 1_000_000, 12_500_000, 20_000_000, null],
    ['anthropic-opus-5-5_2026-10-07', anthropic, 'claude-opus-5-5', 4_000_000, 20_000_000, 200_000, 5_000_000, 8_000_000, null],
    ['anthropic-opus-5_2026-10-07', anthropic, 'claude-opus-5', 5_000_000, 25_000_000, 500_000, 6_250_000, 10_000_000, null],
    ['anthropic-sonnet-5-5_2026-10-07', anthropic, 'claude-sonnet-5-5', 2_000_000, 10_000_000, 200_000, 2_500_000, 4_000_000, null],
    ['anthropic-sonnet-5_2026-10-07', anthropic, 'claude-sonnet-5', 2_000_000, 10_000_000, 200_000, 2_500_000, 4_000_000, null],
    ['anthropic-haiku-4-5_2026-10-07', anthropic, 'claude-haiku-4-5 claude-haiku-4-5-20251001', 1_000_000, 5_000_000, 100_000, 1_250_000, 2_000_000, null],
    ['openai-gpt-6-astra_2026-10-07', openaiModel('gpt-6-astra'), 'gpt-6-astra', 10_000_000, 50_000_000, 1_000_000, 12_500_000, null, [272_001, 20_000_000, 75_000_000, 2_000_000, 25_000_000]],
    ['openai-gpt-6-sol_2026-10-07', openaiModel('gpt-6-sol'), 'gpt-6-sol', 2_000_000, 10_000_000, 200_000, 2_500_000, null, [272_001, 4_000_000, 15_000_000, 400_000, 5_000_000]],
    ['openai-gpt-6-luna_2026-10-07', openaiModel('gpt-6-luna'), 'gpt-6-luna', 100_000, 500_000, 10_000, 125_000, null, [272_001, 200_000, 750_000, 20_000, 250_000]],
    ['openai-gpt-5.6-sol_2026-10-07', openaiModel('gpt-5.6-sol'), 'gpt-5.6-sol', 4_000_000, 20_000_000, 400_000, 5_000_000, null, [272_001, 8_000_000, 30_000_000, 800_000, 10_000_000]],
    ['openai-gpt-5.6-terra_2026-10-07', openaiModel('gpt-5.6-terra'), 'gpt-5.6-terra', 2_000_000, 12_000_000, 200_000, 2_500_000, null, [272_001, 4_000_000, 18_000_000, 400_000, 5_000_000]],
    ['openai-gpt-5.6-luna_2026-10-07', openaiModel('gpt-5.6-luna'), 'gpt-5.6-luna', 200_000, 1_200_000, 20_000, 250_000, null, [272_001, 400_000, 1_800_000, 40_000, 500_000]],
    ['openrouter-claude-sonnet-5_2026-10-07', 'https://openrouter.ai/anthropic/claude-sonnet-5', 'anthropic/claude-sonnet-5 anthropic/claude-sonnet-5-20260630', 2_000_000, 10_000_000, 200_000, 2_500_000, 4_000_000, null],
    ['openrouter-gpt-5.6-terra_2026-10-07', 'https://openrouter.ai/openai/gpt-5.6-terra', 'openai/gpt-5.6-terra openai/gpt-5.6-terra-20260709', 2_000_000, 12_000_000, 200_000, 2_500_000, null, [272_000, 4_000_000, 18_000_000, 400_000, 5_000_000]],
    ['openrouter-deepseek-v4.1-flash_2026-10-07', 'https://openrouter.ai/deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash deepseek/deepseek-v4.1-flash-20260910', 50_000, 1_200_000, 20_000, null, null, null],
    ['openrouter-glm-5.3-flash_2026-10-07', 'https://openrouter.ai/z-ai/glm-5.3-flash', 'z-ai/glm-5.3-flash z-ai/glm-5.3-flash-20260826', 36_000, 500_000, 36_000, null, null, null],
    ['openrouter-kimi-k3_2026-10-07', 'https://openrouter.ai/moonshotai/kimi-k3', 'moonshotai/kimi-k3 moonshotai/kimi-k3-20260715', 615_000, 13_000_000, 450_000, null, null, null],
  ]);
  assert.deepEqual(
    PRICE_CATALOGS_2026_10_07.flatMap((version) => {
      const rate = version.rates[0];
      return rate?.basis === 'image_tokens'
        ? [[version.id, version.sourceUrl, rate.modelId, rate.textInputMicrosPerUnit, rate.imageInputMicrosPerUnit, rate.imageOutputMicrosPerUnit]]
        : [];
    }),
    [
      ['openai-image-gpt-image-2.5-flare_2026-10-07', openaiModel('gpt-image-2.5-flare'), 'gpt-image-2.5-flare', 5_000_000, 8_000_000, 30_000_000],
      ['openai-image-gpt-image-2.5-sunburst_2026-10-07', openaiModel('gpt-image-2.5-sunburst'), 'gpt-image-2.5-sunburst', 5_000_000, 8_000_000, 30_000_000],
    ],
  );
  const reviewedAt = Date.UTC(2026, 9, 7);
  for (const version of PRICE_CATALOGS_2026_10_07) {
    assert.equal(version.effectiveFrom, reviewedAt, version.id);
    assert.equal(version.reviewedAt, reviewedAt, version.id);
    assert.equal(
      version.reviewDueAt,
      version.id === 'openai-gpt-5.6-sol_2026-10-07' ? Date.UTC(2026, 10, 22) : Date.UTC(2027, 0, 5),
      version.id,
    );
  }
});

test('the 2026-10-24 catalog copies GPT-6.1 Sol\'s and Claude Haiku 5.5\'s list prices and Sonnet 5.5\'s corrected cache read', () => {
  const reviewedAt = Date.UTC(2026, 9, 24);
  assert.deepEqual(PRICE_CATALOGS_2026_10_24.map((version) => {
    const rate = tokenRate(version);
    return [version.id, version.providerId, version.sourceUrl, version.effectiveFrom, version.reviewedAt, version.reviewDueAt,
      rate.modelAliases, rate.inputMicrosPerUnit, rate.outputMicrosPerUnit, rate.cacheReadMicrosPerUnit,
      rate.cacheWriteMicrosPerUnit, rate.cacheWrite1hMicrosPerUnit ?? null, rate.longContext];
  }), [[
    'openai-gpt-6.1-sol_2026-10-24', 'openai', 'https://developers.openai.com/api/docs/pricing', reviewedAt, reviewedAt,
    Date.UTC(2027, 0, 22), ['gpt-6.1-sol'], 2_000_000, 10_000_000, 100_000, 2_500_000, null,
    { fromPromptTokens: 272_001, inputMicrosPerUnit: 4_000_000, outputMicrosPerUnit: 15_000_000, cacheReadMicrosPerUnit: 200_000, cacheWriteMicrosPerUnit: 5_000_000 },
  ], [
    'anthropic-haiku-5-5_2026-10-24', 'anthropic', 'https://platform.claude.com/docs/en/about-claude/pricing', reviewedAt, reviewedAt,
    Date.UTC(2027, 0, 22), ['claude-haiku-5-5'], 100_000, 500_000, 10_000, 125_000, 200_000,
    { fromPromptTokens: 100_001, inputMicrosPerUnit: 500_000, outputMicrosPerUnit: 2_500_000, cacheReadMicrosPerUnit: 50_000, cacheWriteMicrosPerUnit: 625_000, cacheWrite1hMicrosPerUnit: 1_000_000 },
  ], [
    'anthropic-sonnet-5-5_2026-10-24', 'anthropic', 'https://platform.claude.com/docs/en/about-claude/pricing', reviewedAt, reviewedAt,
    Date.UTC(2027, 0, 22), ['claude-sonnet-5-5'], 2_000_000, 10_000_000, 100_000, 2_500_000, 4_000_000, undefined,
  ]]);
});

test('the 2026-11-05 catalog prices GPT Image 2.6 Flare and Sunburst, and re-reviews the 2.5 models, at the Images endpoint rates', () => {
  const reviewedAt = Date.UTC(2026, 10, 5);
  const openaiModel = (id: string) => `https://developers.openai.com/api/docs/models/${id}`;
  assert.deepEqual(PRICE_CATALOGS_2026_11_05.map((version) => {
    const rate = imageRate(version);
    return [version.id, version.providerId, version.sourceUrl, version.effectiveFrom, version.reviewedAt, version.reviewDueAt,
      rate.modelAliases, rate.textInputMicrosPerUnit, rate.imageInputMicrosPerUnit, rate.imageOutputMicrosPerUnit];
  }), ([
    ['openai-image-gpt-image-2.6-flare_2026-11-05', 'gpt-image-2.6-flare'],
    ['openai-image-gpt-image-2.6-sunburst_2026-11-05', 'gpt-image-2.6-sunburst'],
    ['openai-image-gpt-image-2.5-flare_2026-11-05', 'gpt-image-2.5-flare'],
    ['openai-image-gpt-image-2.5-sunburst_2026-11-05', 'gpt-image-2.5-sunburst'],
  ] as const).map(([id, model]) => [
    id, 'openai', openaiModel(model), reviewedAt, reviewedAt, Date.UTC(2027, 1, 3), [model], 5_000_000, 8_000_000, 30_000_000,
  ]));
});

test('the Gemini catalog charges each introductory price until its end date, then the later price, with no review between', () => {
  const page = 'https://aistudio.google.com/docs/pricing';
  const reviewedAt = Date.UTC(2026, 10, 6);
  const december = Date.UTC(2026, 11, 1);
  const january = Date.UTC(2027, 0, 1);
  const days90 = 90 * 24 * 60 * 60 * 1_000;
  assert.deepEqual(PRICE_CATALOGS_2026_11_06_GEMINI.map((version) => {
    const rate = tokenRate(version);
    return [version.id, version.providerId, version.sourceUrl, version.effectiveFrom, version.reviewedAt, version.reviewDueAt,
      rate.modelAliases, rate.inputMicrosPerUnit, rate.outputMicrosPerUnit, rate.cacheReadMicrosPerUnit,
      rate.cacheWriteMicrosPerUnit ?? null, rate.longContext ?? null];
  }), [
    ['google-gemini-4-argon_2026-11-06', 'google', page, reviewedAt, reviewedAt, december,
      ['gemini-4-argon'], 2_000_000, 10_000_000, 100_000, null, null],
    ['google-gemini-4-argon_2026-12-01', 'google', page, december, reviewedAt, december + days90,
      ['gemini-4-argon'], 4_000_000, 20_000_000, 200_000, null, null],
    ['google-gemini-3.8-flash_2026-11-06', 'google', page, reviewedAt, reviewedAt, january,
      ['gemini-3.8-flash'], 750_000, 3_750_000, 75_000, null, null],
    ['google-gemini-3.8-flash_2027-01-01', 'google', page, january, reviewedAt, january + days90,
      ['gemini-3.8-flash'], 1_500_000, 7_500_000, 150_000, null, null],
    ['google-gemini-3.5-flash-lite_2026-11-06', 'google', page, reviewedAt, reviewedAt, reviewedAt + days90,
      ['gemini-3.5-flash-lite'], 300_000, 2_500_000, 30_000, null, null],
  ]);
  const charged = (model: string, at: number) =>
    priceCatalogFor('standard_input_output', 'google', model, at)?.version.id;
  assert.equal(charged('gemini-4-argon', reviewedAt - 1), undefined, 'no Gemini price before the review');
  assert.equal(charged('gemini-4-argon', december - 1), 'google-gemini-4-argon_2026-11-06');
  assert.equal(charged('gemini-4-argon', december), 'google-gemini-4-argon_2026-12-01');
  assert.equal(charged('gemini-3.8-flash', january - 1), 'google-gemini-3.8-flash_2026-11-06');
  assert.equal(charged('gemini-3.8-flash', january), 'google-gemini-3.8-flash_2027-01-01');
  assert.equal(charged('gemini-3.5-flash-lite', Date.UTC(2026, 11, 25)), 'google-gemini-3.5-flash-lite_2026-11-06');
  assert.equal(charged('gemini-2.5-flash', january), undefined, 'only the reviewed models have a price');
});

test('Gemini Carbon has its own Standard price starting at review and leaves Argon alone', () => {
  const at = Date.UTC(2026, 11, 27, 23, 15, 51);
  const price = (model: string, time: number) => priceCatalogFor('standard_input_output', 'google', model, time)?.version;
  assert.equal(price('gemini-4-carbon', at - 1), undefined);
  const carbon = price('gemini-4-carbon', at);
  assert.ok(carbon);
  assert.equal(carbon.id, 'google-gemini-4-carbon_2026-12-27-review');
  assert.equal(carbon.reviewedAt, at);
  assert.equal(carbon.effectiveFrom, at);
  assert.equal(carbon.sourceUrl, 'https://aistudio.google.com/docs/pricing');
  const rate = tokenRate(carbon);
  assert.deepEqual(rate.modelAliases, ['gemini-4-carbon']);
  assert.equal(rate.unitScale, 1_000_000);
  assert.deepEqual([rate.inputMicrosPerUnit, rate.outputMicrosPerUnit, rate.cacheReadMicrosPerUnit, rate.cacheWriteMicrosPerUnit],
    [4_000_000, 20_000_000, 200_000, undefined]);
  assert.equal(price('gemini-4-argon', at)?.id, 'google-gemini-4-argon_2026-12-25-review');
});

test('Neon and Helium Standard rates cover long prompts and the scheduled cache-write change', () => {
  const at = Date.UTC(2026, 11, 29, 0, 33);
  const paidWrites = Date.UTC(2027, 0, 12);
  for (const [id, input, output, read, write] of [
    ['gemini-4-neon', 3_000_000, 15_000_000, 150_000, 3_750_000],
    ['gemini-helium', 1_500_000, 7_500_000, 75_000, 1_875_000],
  ] as const) {
    const price = (time: number) => priceCatalogFor('standard_input_output', 'google', id, time);
    assert.equal(price(at - 1), null);
    for (const time of [at, paidWrites - 1, paidWrites]) {
      const { version, rate } = price(time)!;
      assert.equal(version.sourceUrl, 'https://aistudio.google.com/docs/pricing');
      assert.equal(version.reviewedAt, at);
      assert.equal(version.effectiveFrom, time < paidWrites ? at : paidWrites);
      assert.equal(version.reviewDueAt, time < paidWrites ? paidWrites : paidWrites + 90 * 86_400_000);
      assert.deepEqual(rate.modelAliases, [id]);
      assert.equal(rate.unitScale, 1_000_000);
      assert.equal(rate.longContext, undefined);
      assert.deepEqual([rate.inputMicrosPerUnit, rate.outputMicrosPerUnit, rate.cacheReadMicrosPerUnit,
        rate.cacheWriteMicrosPerUnit], [input, output, read, time < paidWrites ? undefined : write]);
    }
  }
});

test('the OpenRouter makers catalog prices each model at its maker\'s own endpoint from when it was read', () => {
  const readAt = Date.UTC(2026, 9, 7, 15, 57);
  const reviewDueAt = Date.UTC(2027, 0, 5, 15, 57);
  assert.deepEqual(
    PRICE_CATALOGS_2026_10_07_OPENROUTER_MAKERS.map((version) => {
      const rate = tokenRate(version);
      return [
        version.id,
        version.sourceUrl,
        rate.modelAliases.join(' '),
        rate.inputMicrosPerUnit,
        rate.outputMicrosPerUnit,
        rate.cacheReadMicrosPerUnit,
        rate.cacheWriteMicrosPerUnit ?? null,
        rate.cacheWrite1hMicrosPerUnit ?? null,
        rate.longContext ?? null,
        version.effectiveFrom,
        version.reviewedAt,
        version.reviewDueAt,
      ];
    }),
    [
      ['openrouter-deepseek-v4.1-flash_2026-10-07-maker', 'https://openrouter.ai/api/v1/models/deepseek/deepseek-v4.1-flash/endpoints', 'deepseek/deepseek-v4.1-flash deepseek/deepseek-v4.1-flash-20260910', 150_000, 600_000, 3_000, null, null, null, readAt, readAt, reviewDueAt],
      ['openrouter-glm-5.3-flash_2026-10-07-maker', 'https://openrouter.ai/api/v1/models/z-ai/glm-5.3-flash/endpoints', 'z-ai/glm-5.3-flash z-ai/glm-5.3-flash-20260826', 150_000, 500_000, 30_000, null, null, null, readAt, readAt, reviewDueAt],
      ['openrouter-kimi-k3_2026-10-07-maker', 'https://openrouter.ai/api/v1/models/moonshotai/kimi-k3/endpoints', 'moonshotai/kimi-k3 moonshotai/kimi-k3-20260715', 3_000_000, 15_000_000, 300_000, null, null, null, readAt, readAt, reviewDueAt],
    ],
  );
  assert.deepEqual(
    ['deepseek/deepseek-v4.1-flash', 'z-ai/glm-5.3-flash', 'moonshotai/kimi-k3'].map((slug) =>
      [readAt - 1, readAt, reviewDueAt - 1].map((at) => priceCatalogFor('standard_input_output', 'openrouter', slug, at, HAND_WRITTEN)?.version.id)),
    [
      ['openrouter-deepseek-v4.1-flash_2026-10-07', 'openrouter-deepseek-v4.1-flash_2026-10-07-maker', 'openrouter-deepseek-v4.1-flash_2026-10-07-maker'],
      ['openrouter-glm-5.3-flash_2026-10-07', 'openrouter-glm-5.3-flash_2026-10-07-maker', 'openrouter-glm-5.3-flash_2026-10-07-maker'],
      ['openrouter-kimi-k3_2026-10-07', 'openrouter-kimi-k3_2026-10-07-maker', 'openrouter-kimi-k3_2026-10-07-maker'],
    ],
  );
});

test('catalog tables install transactionally and repeated install cannot duplicate rates', () => {
  const db = openStateDb(':memory:');
  try {
    installReleasePriceCatalogs(db);
    installReleasePriceCatalogs(db);
    const versions = db.get('SELECT COUNT(*) AS count FROM usage_price_versions');
    const rates = db.get('SELECT COUNT(*) AS count FROM usage_price_rates');
    assert.equal(versions?.count, RELEASE_PRICE_CATALOGS.length);
    assert.equal(rates?.count, RELEASE_PRICE_CATALOGS.length);
    const source = db.get(
      `SELECT source_url, content_hash FROM usage_price_versions
       WHERE price_version_id = 'openai_2026-07-28'`,
    );
    assert.equal(source?.source_url, 'https://developers.openai.com/api/docs/models/gpt-4.1-mini');
    assert.match(String(source?.content_hash), /^[a-f0-9]{64}$/);
  } finally {
    db.close();
  }
});

test('catalog install upgrades a legacy rate table before adding cache-aware prices', () => {
  const db = openStateDb(':memory:');
  try {
    db.exec(
      `CREATE TABLE usage_price_rates (
        price_version_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        model_aliases_json TEXT NOT NULL,
        currency TEXT NOT NULL,
        unit_scale INTEGER NOT NULL,
        input_micros_per_unit INTEGER NOT NULL,
        output_micros_per_unit INTEGER NOT NULL,
        basis TEXT NOT NULL,
        PRIMARY KEY (price_version_id, provider_id, model_id)
      )`,
    );

    installReleasePriceCatalogs(db);
    installReleasePriceCatalogs(db);

    const columns = db.all('PRAGMA table_info(usage_price_rates)');
    assert.equal(columns.some((row) => row.name === 'cache_read_micros_per_unit'), true);
    assert.equal(columns.some((row) => row.name === 'cache_write_micros_per_unit'), true);
    const cached = db.get(
      `SELECT cache_read_micros_per_unit, cache_write_micros_per_unit
       FROM usage_price_rates
       WHERE price_version_id = 'cloudflare-binding-cache_2026-08-17'`,
    );
    assert.equal(cached?.cache_read_micros_per_unit, 260_000);
    assert.equal(cached?.cache_write_micros_per_unit, 1_400_000);
  } finally {
    db.close();
  }
});

test('installing binding price coverage backfills unknown estimates once without breaking terminal idempotency', () => {
  const db = openStateDb(':memory:');
  const observedAt = Date.UTC(2026, 6, 30, 16);
  const terminal = {
    operationId: 'binding_demo_operation',
    executionId: 'binding_demo_execution',
    status: 'completed' as const,
    finishedAt: observedAt,
    observedAt,
    providerRoute: 'cloudflare',
    requestedProvider: 'cloudflare',
    requestedModel: '@cf/zai-org/glm-5.2',
    returnedProvider: 'cloudflare',
    returnedModel: '@cf/zai-org/glm-5.2',
    credentialRefId: null,
    credentialVersion: null,
    usageCompleteness: 'complete' as const,
    inputTokens: 58_666,
    outputTokens: 28,
    totalTokens: 58_694,
    usageUnknownReason: null,
    estimateCompleteness: 'unknown' as const,
    estimateAmountMicros: null,
    estimateCurrency: null,
    priceVersionId: null,
    priceUnknownReason: 'price_unknown' as const,
  };
  try {
    const before = new UsageStoreLogic(db, () => observedAt);
    before.admitOperation({
      operationId: terminal.operationId,
      operationKind: 'interactive_turn',
      sourceId: terminal.operationId,
      startedAt: observedAt - 1,
      installationId: 'test',
      workspaceId: 'T_TEST',
      agentId: 'agent_default',
      agentLabel: 'Default',
      channelId: 'C_TEST',
      channelLabel: 'bot-test',
      conversationKind: 'named_channel',
      requestedProvider: terminal.requestedProvider,
      requestedModel: terminal.requestedModel,
      credentialRefId: null,
      credentialVersion: null,
    });
    before.recordTerminal(terminal);

    db.run(
      'DELETE FROM usage_price_rates WHERE price_version_id = ?',
      'cloudflare-binding_2026-07-30',
    );
    db.run(
      'DELETE FROM usage_price_versions WHERE price_version_id = ?',
      'cloudflare-binding_2026-07-30',
    );

    const after = new UsageStoreLogic(db, () => observedAt + 1);
    const measurement = after.getOperation(terminal.operationId)?.measurements[0];
    assert.equal(measurement?.estimateCompleteness, 'complete');
    assert.equal(measurement?.estimateAmountMicros, 82_256);
    assert.equal(measurement?.estimateCurrency, 'USD');
    assert.equal(measurement?.priceVersionId, 'cloudflare-binding_2026-07-30');
    assert.equal(measurement?.priceUnknownReason, null);
    assert.equal(
      after.listUsageAuditEvents(500).some((event) =>
        event.eventType === 'usage.estimates_backfilled' &&
        JSON.parse(event.metadataJson).measurementCount === 1),
      true,
    );

    assert.doesNotThrow(() => after.recordTerminal(terminal));
    const reinitialized = new UsageStoreLogic(db, () => observedAt + 2);
    assert.equal(
      reinitialized.listUsageAuditEvents(500).filter((event) =>
        event.eventType === 'usage.estimates_backfilled').length,
      1,
    );
  } finally {
    db.close();
  }
});
