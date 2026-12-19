// Evaluate code only. A real turn still owns all reads, registration and retries.
export function primeRunner(engine: boolean) {
  return Promise.allSettled([
    import('./runner-read-bundles.ts'),
    import('./turn-plan-reads.ts'),
    import('./turn-funding.ts'),
    import('./answer-release.ts'),
    import('./turn-envelope-builder.ts'),
    import('./stage-turn.ts'),
    import('./submission-tool-calls.ts'),
    import('./progressive-relay.ts'),
    import('../observability/turn-timeline.ts'),
    import('../routines/side-effects.ts'),
    ...(engine ? [
      import('../agents/engine-route.ts'),
      import('../agents/submission-shadow.ts'),
      import('./early-engine.ts'),
      import('../sandbox/native/engine-host.ts'),
      import('../sandbox/native/engine-prediction.ts'),
    ] : []),
  ]);
}
