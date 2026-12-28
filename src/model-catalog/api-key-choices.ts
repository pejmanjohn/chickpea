import type { ModelCatalogEntry } from './types.ts';

// API-key choices shipped only with the app. Publishing these profiles in
// hosted v1 would make older installations reject the entire document.
export const BUNDLED_API_KEY_ADDITIONS: readonly ModelCatalogEntry[] = [
  {
    id: 'openai/gpt-6.3-astra',
    displayName: 'GPT-6.3 Astra',
    lanes: { openai_api_key: 'openai-platform-responses-astra-tier@2' },
  },
  {
    id: 'openai/gpt-6.2-sol',
    displayName: 'GPT-6.2 Sol',
    lanes: { openai_api_key: 'openai-platform-responses-sol-tier@2' },
  },
  {
    id: 'openai/gpt-6.2-astra',
    displayName: 'GPT-6.2 Astra',
    lanes: { openai_api_key: 'openai-platform-responses-astra-tier@2' },
  },
  {
    id: 'anthropic/claude-opus-5-6',
    displayName: 'Claude Opus 5.6',
    lanes: { anthropic_api_key: 'anthropic-messages-opus-tier@2' },
  },
  {
    id: 'anthropic/claude-sonnet-5-6',
    displayName: 'Claude Sonnet 5.6',
    lanes: { anthropic_api_key: 'anthropic-messages-sonnet-tier@2' },
  },
];

// Pi supplies Fable and Haiku directly, with no catalog profile.
export const API_KEY_PICKER_FIRST = {
  anthropic: [
    'anthropic/claude-fable-5-2',
    ...BUNDLED_API_KEY_ADDITIONS.filter(entry => entry.lanes.anthropic_api_key).map(entry => entry.id),
    'anthropic/claude-haiku-5-5',
  ],
  openai: BUNDLED_API_KEY_ADDITIONS.filter(entry => entry.lanes.openai_api_key).map(entry => entry.id),
};
