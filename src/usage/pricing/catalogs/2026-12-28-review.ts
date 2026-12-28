import { ANTHROPIC_PRICING_URL, openAiModelUrl, reviewVersions } from './review.ts';

const REVIEWED_AT = Date.UTC(2026, 11, 28, 21, 21);
const REVIEW_DUE_AT = REVIEWED_AT + 90 * 24 * 60 * 60 * 1_000;

export const PRICE_CATALOGS_2026_12_28_REVIEW = reviewVersions(REVIEWED_AT, REVIEW_DUE_AT, [
  // Claude API standard rates, including both 5-minute and 1-hour writes.
  // The existing Haiku 5.5 review already covers both sides of 100K.
  ['anthropic', 'claude-fable-5-2', ANTHROPIC_PRICING_URL, { input: 8_000_000, output: 40_000_000, cacheRead: 200_000, cacheWrite: 10_000_000, cacheWrite1h: 16_000_000 }],
  ['anthropic', 'claude-opus-5-6', ANTHROPIC_PRICING_URL, { input: 4_000_000, output: 20_000_000, cacheRead: 200_000, cacheWrite: 5_000_000, cacheWrite1h: 8_000_000 }],
  ['anthropic', 'claude-sonnet-5-6', ANTHROPIC_PRICING_URL, { input: 2_000_000, output: 10_000_000, cacheRead: 100_000, cacheWrite: 2_500_000, cacheWrite1h: 4_000_000 }],
  // Each model page lists Standard prices for 30-minute writes. Above
  // 272K input tokens the higher rates apply to the entire request.
  ['openai', 'gpt-6.3-astra', openAiModelUrl, { input: 8_000_000, output: 40_000_000, cacheRead: 400_000, cacheWrite: 10_000_000,
    longContext: { fromPromptTokens: 272_001, input: 16_000_000, output: 60_000_000, cacheRead: 800_000, cacheWrite: 20_000_000 } }],
  ['openai', 'gpt-6.2-sol', openAiModelUrl, { input: 2_000_000, output: 10_000_000, cacheRead: 100_000, cacheWrite: 2_500_000,
    longContext: { fromPromptTokens: 272_001, input: 4_000_000, output: 15_000_000, cacheRead: 200_000, cacheWrite: 5_000_000 } }],
  ['openai', 'gpt-6.2-astra', openAiModelUrl, { input: 8_000_000, output: 40_000_000, cacheRead: 400_000, cacheWrite: 10_000_000,
    longContext: { fromPromptTokens: 272_001, input: 16_000_000, output: 60_000_000, cacheRead: 800_000, cacheWrite: 20_000_000 } }],
]);
