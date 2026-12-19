import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { StateDb } from '../state/state-db.ts';
import { threadRunnerStub } from './thread-runner-rpc.ts';
import { storedRunnerKey } from './turn-jobs.ts';
import { isWebConversationId } from './web-conversation-id.ts';

type Recent = { id: string; runner: string; until: number; next: number };
const recent = new WeakMap<StateDb, Map<string, Recent>>();
const minute = 60_000;

// Hosted erasure can contact the runner directly, without telling this store.
// Standalone refuses those host calls. Only consider already settled Slack runners.
export function settled(db: StateDb, env: PlatformEnv, id: string, now = Date.now()) {
  if (deploymentServesManyInstallations(env)) return;
  const row = db.get(
    `SELECT thread_key, turn_json, assignment_json, enqueued_at FROM turn_jobs
     WHERE id = ? AND delivered = 1 AND executor = 'runner'
       AND json_extract(turn_json, '$.agentAsk') IS NULL
       AND json_extract(turn_json, '$.setupWake') IS NULL`, id);
  if (typeof row?.thread_key !== 'string' || isWebConversationId(row.thread_key.split(':')[1])) return;
  const runner = storedRunnerKey(row.turn_json, row.assignment_json);
  // Anchor to the same clock as the store tick. A terminal retry cannot extend it.
  const until = Number(row.enqueued_at) + 10 * minute;
  if (!runner || !(until > now)) return;
  const threads = recent.get(db) ?? new Map<string, Recent>();
  recent.set(db, threads);
  if (threads.get(row.thread_key)?.id === id) return;
  threads.delete(row.thread_key);
  threads.set(row.thread_key, { id, runner, until, next: now + minute });
  if (threads.size > 4) threads.delete(threads.keys().next().value!);
}

export async function pingRecent(db: StateDb, env: PlatformEnv, now = Date.now()) {
  const threads = recent.get(db);
  if (!threads || deploymentServesManyInstallations(env)) return;
  const calls = [];
  for (const [key, thread] of threads) {
    if (now >= thread.until) {
      threads.delete(key);
      continue;
    }
    if (now < thread.next) continue;
    thread.next = now + minute;
    // Require a live owner and the same tenure. Even an acknowledged Stop
    // can leave work in the runner, so skip threads with a retained Stop.
    const live = db.get(
      `SELECT 1 FROM turn_jobs j JOIN config_agent_thread_routes r
         ON r.workspace_id = ? AND r.channel_id = ? AND r.thread_ts = ?
       JOIN config_agents a ON a.id = r.agent_id AND a.lifecycle = 'active' AND a.enabled = 1
       WHERE j.id = ? AND j.thread_key = ? AND j.delivered = 1
         AND r.agent_id = json_extract(j.assignment_json, '$.agentId')
         AND r.owner_incarnation = COALESCE(json_extract(j.assignment_json, '$.ownerIncarnation'), 1)
         AND NOT EXISTS (SELECT 1 FROM turn_jobs t WHERE t.thread_key = j.thread_key
           AND (t.delivered = 0 OR t.stop_notice_at IS NOT NULL OR t.stop_json IS NOT NULL))`,
      ...key.split(':'), thread.id, key);
    if (live) calls.push(threadRunnerStub(env, thread.runner)?.wake(now));
  }
  await Promise.allSettled(calls);
}
