import { GOOGLE_PRICING_URL } from './review.ts';
import { version } from './version.ts';

const REVIEWED_AT = Date.UTC(2026, 11, 29, 0, 33);
const PAID_WRITES_AT = Date.UTC(2027, 0, 12);
const DAY = 24 * 60 * 60 * 1_000;

// Google's Standard tier, in micros per million tokens. Output includes
// thinking. Neither model has a long-prompt surcharge. Implicit writes
// change from ordinary input to 1.25x input on January 12.
// https://ai.google.dev/gemini-api/docs/caching#gemini-4-caching-pricing-changes
export const PRICE_CATALOGS_2026_12_29_GEMINI = [
  { modelId: 'gemini-4-neon', input: 3_000_000, output: 15_000_000, cacheRead: 150_000 },
  { modelId: 'gemini-helium', input: 1_500_000, output: 7_500_000, cacheRead: 75_000 },
].flatMap(({ modelId, input, output, cacheRead }) =>
  [REVIEWED_AT, PAID_WRITES_AT].map(effectiveFrom => version({
    id: `google-${modelId}_${new Date(effectiveFrom).toISOString().slice(0, 10)}`,
    providerId: 'google',
    sourceUrl: GOOGLE_PRICING_URL,
    effectiveFrom,
    reviewedAt: REVIEWED_AT,
    reviewDueAt: effectiveFrom === REVIEWED_AT ? PAID_WRITES_AT : effectiveFrom + 90 * DAY,
    currency: 'USD',
    rates: [{
      providerId: 'google',
      modelId,
      modelAliases: [modelId],
      currency: 'USD',
      unitScale: 1_000_000,
      basis: 'standard_input_output',
      inputMicrosPerUnit: input,
      outputMicrosPerUnit: output,
      cacheReadMicrosPerUnit: cacheRead,
      ...(effectiveFrom === PAID_WRITES_AT && { cacheWriteMicrosPerUnit: input * 1.25 }),
    }],
  })));
