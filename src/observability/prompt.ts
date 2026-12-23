import { AsyncLocalStorage } from 'node:async_hooks';

export const prompt = new AsyncLocalStorage<{
  stopped: boolean;
  check(): Promise<boolean>;
  pending: Promise<void>[];
}>();

// Flue observes synchronously. Join failed-turn diagnostics before unwinding
// the prompt. A missing Stop record always preserves the original failure.
export function classifyPromptFailure(write: (stopped: boolean) => void) {
  const current = prompt.getStore();
  if (!current || current.stopped) return write(!!current);
  current.pending.push(current.check().then(write).catch(() => {}));
}

export function noteStoppedPrompt() {
  const current = prompt.getStore();
  if (current) current.stopped = true;
}
