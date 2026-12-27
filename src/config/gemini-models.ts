import type { Model } from '@earendil-works/pi-ai';
import { GOOGLE_MODELS } from '@earendil-works/pi-ai/providers/google.models';

// https://ai.google.dev/gemini-api/docs/models/gemini-4-carbon
// Pi accepts text and image inputs. We use synchronous generation, without
// the continuation loop required for long decode beyond 65,536 tokens.
const carbon: Model<'google-generative-ai'> = {
  id: 'gemini-4-carbon',
  name: 'Gemini Carbon',
  type: 'chat',
  api: 'google-generative-ai',
  provider: 'google',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  input: ['text', 'image'],
  contextWindow: 1_048_576,
  maxTokens: 65_536,
  reasoning: true,
  thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null },
  // https://ai.google.dev/gemini-api/docs/pricing#gemini-4-carbon (Standard, implicit caching only)
  cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
};

/** The only Gemini models Chickpea offers, in picker order. */
export const OFFERED_GEMINI_MODELS = {
  'gemini-4-carbon': carbon,
  'gemini-3.8-flash': GOOGLE_MODELS['gemini-3.8-flash'],
  'gemini-3.5-flash-lite': { ...GOOGLE_MODELS['gemini-3.5-flash-lite'], name: 'Gemini 3.5 Flash-Lite' },
} as const satisfies Record<string, Model<'google-generative-ai'>>;

// Existing Google projects can still call Argon. Keep its id and name for
// saved selections. https://ai.google.dev/gemini-api/docs/deprecations#gemini-4-models
export const GEMINI_MODELS = {
  ...OFFERED_GEMINI_MODELS,
  'gemini-4-argon': GOOGLE_MODELS['gemini-4-argon'],
};

export const LEGACY_GEMINI_MODEL = 'google/gemini-4-argon';

export type GeminiModelId = keyof typeof GEMINI_MODELS;

export function isGeminiModelId(id: string): id is GeminiModelId {
  return Object.hasOwn(GEMINI_MODELS, id);
}
