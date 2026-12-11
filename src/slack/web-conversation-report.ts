import { tagStateStub } from '../config/state-rpc.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { buildSupportsWebConversations } from './web-conversation-support.ts';

/**
 * Whether the installation's executing objects run turns in a web
 * conversation, for the chat routes to stay off until they do. On Cloudflare
 * the state store answers from its own build: it holds every turn row, runs
 * the alarm executor, and is the one object a deploy leaves on older code
 * that a new web conversation reaches. A thread runner and an Agent object
 * are named for the conversation, so a new conversation's start on the code
 * serving then, and each checks its own build as it takes a turn up. A store
 * from before the question refuses it as an unknown operation, and one that
 * cannot be asked counts as not yet. Node is one process and one build.
 */
export async function installationSupportsWebConversations(env: PlatformEnv | undefined): Promise<boolean> {
  if (!env?.TAG_STATE) return buildSupportsWebConversations();
  try {
    const answer = await tagStateStub(env).threadRunnerTurn({ kind: 'supportsWebConversations' });
    return answer.ok && answer.value === true;
  } catch {
    return false;
  }
}
