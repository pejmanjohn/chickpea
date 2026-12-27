import { GOOGLE_PRICING_URL, reviewVersions } from './review.ts';

const REVIEWED_AT = Date.UTC(2026, 11, 27, 23, 15, 51);
const REVIEW_DUE_AT = REVIEWED_AT + 90 * 24 * 60 * 60 * 1_000;

// https://ai.google.dev/gemini-api/docs/pricing#gemini-4-carbon
// Standard paid tier, including thinking tokens in output. Caching is implicit.
export const PRICE_CATALOGS_2026_12_27_REVIEW = reviewVersions(REVIEWED_AT, REVIEW_DUE_AT, [
  ['google', 'gemini-4-carbon', GOOGLE_PRICING_URL, { input: 4_000_000, output: 20_000_000, cacheRead: 200_000 }],
]);
