export function primeAgent(engine: boolean) {
  return Promise.allSettled([
    import('./model-access-lookup.ts'),
    import('./shared-prefix.ts'),
    import('./openai-prompt-cache.ts'),
    import('../slack/answer-batch.ts'),
    ...(engine ? [
      import('./native-engine-provider.ts'),
      import('./engine-route.ts'),
      import('./submission-digest.ts'),
      import('../slack/first-word.ts'),
    ] : []),
  ]);
}
