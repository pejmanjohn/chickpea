import type { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { getSlackStateStore, type PlatformEnv } from '../config/state-backend.ts';
import { noteStoppedPrompt } from '../observability/prompt.ts';
import { currentFlueObservationContext } from '../work/model-invocation.ts';
import { answerReleaseSetting } from './answer-release-setting.ts';
import { forwardFirstWord } from './first-word.ts';
import { canBatchAnswer } from './presentation-tool-policy.ts';

export async function batchAnswer(
  source: AssistantMessageEventStream, target: AssistantMessageEventStream, fail: (error: unknown) => void,
  env?: PlatformEnv, signal?: AbortSignal,
) {
  return forwardFirstWord(source, target, signal, () => {
    const host = answerReleaseSetting(env);
    if (!canBatchAnswer(!!host)) return false;
    if (!host) return 'declared';
    const id = currentFlueObservationContext()?.target?.turnJobId;
    if (!id) return 'host';
    return { ...host, stopped: () => stopped(id, env, signal) };
  }, fail);
}

// A recorded Stop can precede delivery of Flue's abort signal.
async function stopped(id: string, env?: PlatformEnv, signal?: AbortSignal) {
  const timeout = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => timeout.resolve(undefined), 2000);
  try {
    const view = await Promise.race([getSlackStateStore(env).turnJobView?.(id), timeout.promise]);
    if (!view) throw new Error('The state store cannot read the turn.');
    if (view.status !== 'pending' || !view.job) return true;
    if (view.job.stop?.role !== 'stopped') return false;
  } finally {
    clearTimeout(timer);
  }
  noteStoppedPrompt();
  // Like the native provider, allow one abort window. Flue needs its own
  // signal to settle the submission as aborted.
  if (signal && !signal.aborted) {
    const received = Promise.withResolvers<void>();
    const onAbort = () => received.resolve();
    const deadline = setTimeout(onAbort, 5000);
    signal.addEventListener('abort', onAbort, { once: true });
    try { await received.promise; } finally {
      clearTimeout(deadline);
      signal.removeEventListener('abort', onAbort);
    }
  }
  return true;
}
