import type { Model } from '@earendil-works/pi-ai';

import type { CompiledModelProfileId, ModelProfileId } from './types.ts';

const OPENAI_SUBSCRIPTION_API_BASE = 'https://chatgpt.com/backend-api';
const OPENAI_API_BASE = 'https://api.openai.com/v1';
const ANTHROPIC_API_BASE = 'https://api.anthropic.com';

function openAiApiModel(
  cost: Model<string>['cost'],
  reasoningRequired = false,
): Model<'openai-responses'> {
  return {
    id: 'catalog-candidate',
    name: 'Catalog candidate',
    api: 'openai-responses',
    provider: 'openai',
    baseUrl: OPENAI_API_BASE,
    reasoning: true,
    input: ['text', 'image'],
    cost,
    contextWindow: 272_000,
    maxTokens: 128_000,
    // The map leaves out Pi's `max` ThinkingLevel, so Pi clamps a `max`
    // request on these profiles to `xhigh`.
    thinkingLevelMap: {
      // Pi sends the `off` value as the default reasoning effort. `null`
      // omits it for models that reject `none`.
      off: reasoningRequired ? null : 'none',
      minimal: null,
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
    },
    // Pi's own GPT-5.6 and GPT-6 entries carry these flags. Without them a
    // model Pi does not know yet would lose explicit prompt cache
    // breakpoints, tool search and strict tools.
    compat: {
      supportsStrictMode: true,
      supportsOpenAIGrammarTools: true,
      supportsAdditionalTools: true,
      supportsToolSearch: true,
      supportsMidConvoSystemMessages: true,
      supportsExplicitPromptCacheMode: true,
    },
  };
}

/**
 * Every model on these profiles refuses a temperature, and claude-opus-5-5,
 * claude-sonnet-5-5 and claude-fable-5-1 refuse disabled thinking at any
 * effort, so `off: null` makes a call without a thinking level omit it
 * instead of disabling it.
 */
function anthropicApiModel(cost: Model<string>['cost']): Model<'anthropic-messages'> {
  return {
    id: 'catalog-candidate',
    name: 'Catalog candidate',
    api: 'anthropic-messages',
    provider: 'anthropic',
    baseUrl: ANTHROPIC_API_BASE,
    reasoning: true,
    input: ['text', 'image'],
    cost,
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    thinkingLevelMap: { off: null, xhigh: 'xhigh' },
    compat: { forceAdaptiveThinking: true, supportsTemperature: false },
  };
}

// Omit disabled reasoning and pass through every effort from low to max.
const REQUIRED_REASONING = {
  off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max',
} as const;

function openAiMaxEffortModel(cost: Model<string>['cost']): Model<'openai-responses'> {
  return { ...openAiApiModel(cost, true), thinkingLevelMap: REQUIRED_REASONING };
}

function adaptiveClaudeModel(cost: Model<string>['cost']): Model<'anthropic-messages'> {
  const base = anthropicApiModel(cost);
  return {
    ...base,
    thinkingLevelMap: REQUIRED_REASONING,
    compat: {
      ...base.compat,
      // Pi uses the effort flag to drop thinking blocks whose prefix changed.
      // Leave strict tools off until Pi handles 5.6 schema enforcement failures.
      supportsMidConvoEffort: true,
      supportsMidConvoSystemMessages: true,
      supportsMidConvoToolChanges: true,
    },
  };
}

function subscriptionModel(
  contextWindow = 272_000,
  input: Array<'text' | 'image'> = ['text', 'image'],
): Model<'openai-codex-responses'> {
  return {
    id: 'catalog-candidate',
    name: 'Catalog candidate',
    api: 'openai-codex-responses',
    provider: 'openai-codex',
    baseUrl: OPENAI_SUBSCRIPTION_API_BASE,
    reasoning: true,
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 128_000,
    // Since Pi 1.1, a Codex request with no thinking level sends the `off`
    // value, defaulting to `none`. `null` keeps the backend's own default
    // effort, which every subscription model accepts; GPT-6.1 Sol and GPT-6
    // Astra reject `none`.
    thinkingLevelMap: { off: null, minimal: 'low', xhigh: 'xhigh' },
  };
}

const HOSTED_V1_PROFILES: Record<CompiledModelProfileId, Model<string>> = {
  'openai-platform-responses-astra-tier@1': openAiApiModel(
    { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
    true,
  ),
  'openai-platform-responses-sol-tier@1': openAiApiModel(
    { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
  ),
  'openai-platform-responses-terra-tier@1': openAiApiModel(
    { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.125 },
  ),
  'openai-platform-responses-luna-tier@1': openAiApiModel(
    { input: 1, output: 6, cacheRead: 0.1, cacheWrite: 1.25 },
  ),
  'anthropic-messages-opus-tier@1': anthropicApiModel({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 }),
  'anthropic-messages-sonnet-tier@1': anthropicApiModel({ input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }),
  'openai-codex-responses-standard@1': subscriptionModel(),
  'openai-codex-responses-text-only@1': subscriptionModel(128_000, ['text']),
};

const COMPILED_MODEL_PROFILES: Record<ModelProfileId, Model<string>> = {
  ...HOSTED_V1_PROFILES,
  'openai-platform-responses-astra-tier@2': openAiMaxEffortModel({ input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 }),
  'openai-platform-responses-sol-tier@2': openAiMaxEffortModel({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }),
  'anthropic-messages-fable-tier@1': adaptiveClaudeModel({ input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 }),
  'anthropic-messages-haiku-tier@1': adaptiveClaudeModel({ input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }),
  'anthropic-messages-opus-tier@2': adaptiveClaudeModel({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }),
  'anthropic-messages-sonnet-tier@2': adaptiveClaudeModel({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }),
};

export function isHostedModelProfileId(value: unknown): value is CompiledModelProfileId {
  return typeof value === 'string' && Object.hasOwn(HOSTED_V1_PROFILES, value);
}

export function isCompiledModelProfileId(value: unknown): value is ModelProfileId {
  return typeof value === 'string' && Object.hasOwn(COMPILED_MODEL_PROFILES, value);
}

export function compiledModelProfile(
  id: ModelProfileId,
  candidate: { id: string; name: string },
): Model<string> {
  const model = COMPILED_MODEL_PROFILES[id];
  return { ...cloneModel(model), id: candidate.id, name: candidate.name };
}

function cloneModel(model: Model<string>): Model<string> {
  return structuredClone(model);
}
