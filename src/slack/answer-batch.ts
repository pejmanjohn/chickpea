import type { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { PlatformEnv } from '../config/state-backend.ts';
import { boundCurrentRequestConversation } from '../memory/tool-policy.ts';
import { answerReleaseSetting } from './answer-release-setting.ts';
import { forwardFirstWord } from './first-word.ts';
import { canBatchAnswer } from './presentation-tool-policy.ts';

export async function batchAnswer(
  source: AssistantMessageEventStream, target: AssistantMessageEventStream, fail: (error: unknown) => void,
  env?: PlatformEnv, signal?: AbortSignal,
) {
  return forwardFirstWord(source, target, signal, () => {
    const host = answerReleaseSetting(env, boundCurrentRequestConversation()?.channelId);
    return canBatchAnswer(!!host) && (host ?? 'declared');
  }, fail);
}
