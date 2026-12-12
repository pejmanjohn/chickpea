import { tagStateStub } from '../config/state-rpc.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { BUILD_WEB_CONVERSATION_LEVEL } from './web-conversation-support.ts';

/**
 * The web conversation level (web-conversation-support.ts) of the
 * installation's executing objects, for the chat routes to stay off below the
 * level a web turn needs. On Cloudflare the state store answers from its own
 * build: it holds every turn row, runs the alarm executor, and is the one
 * object a deploy leaves on older code that a new web conversation reaches. A
 * thread runner declares its own level as it takes a turn up, and an Agent
 * object checks its own as it stages one. A store from before the question
 * refuses it as an unknown operation, and one that cannot be asked or answers
 * anything but a level counts as 0. The routes' own build may be the older
 * one, whose guards refuse what a newer store would take, so the answer is
 * never above this build's level. Node is one process and one build.
 */
export async function installationWebConversationLevel(
  env: PlatformEnv | undefined,
  buildLevel = BUILD_WEB_CONVERSATION_LEVEL,
): Promise<number> {
  if (!env?.TAG_STATE) return buildLevel;
  try {
    const answer = await tagStateStub(env).threadRunnerTurn({ kind: 'webConversationLevel' });
    return answer.ok && Number.isSafeInteger(answer.value) && answer.value > 0 ? Math.min(buildLevel, answer.value) : 0;
  } catch {
    return 0;
  }
}
