export const engineShapes = {
  'claude-code': { provider: 'anthropic/', pattern: /^anthropic\/claude-[a-z0-9]+(?:[.-][a-z0-9]+)*$/ },
  codex: { provider: 'openai/', pattern: /^openai\/gpt-\d+(?:\.\d+)?(?:-[a-z0-9]+)*$/ },
} as const;
