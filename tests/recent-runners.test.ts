import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pingRecent, settled } from '../src/slack/recent-runners.ts';
import { slackAgentThreadKey } from '../src/slack/thread-key.ts';
import { delivery, HELP_GROUP, message, withLane } from './helpers/gateway-admission-lane.ts';

test('only four recent standalone human runners are pinged, once per minute for ten minutes', async () => {
  await withLane(async lane => {
    const db = lane.config.db;
    const calls: string[] = [];
    const env = { SLACK_THREAD_RUNNER: { getByName(name: string) {
      calls.push(name);
      return { async wake() { throw Error('unreachable'); } };
    } } };
    const now = Date.now();
    for (let i = 0; i < 6; i++) {
      await lane.admit(delivery(message({ ts: (5000 + i) + '.000111', text: `<!subteam^${HELP_GROUP}|@help> what changed?` })));
      const id = lane.jobs[i]!.id;
      db.run("UPDATE turn_jobs SET delivered = 1, status = 'done', executor = 'runner', enqueued_at = ? WHERE id = ?", now, id);
      if (i === 5) db.run("UPDATE turn_jobs SET turn_json = json_set(turn_json, '$.setupWake', 1) WHERE id = ?", id);
      settled(db, env, id, now);
    }
    const keys = lane.jobs.map(j => slackAgentThreadKey(j.turn, j.assignment));
    await pingRecent(db, env, now + 59_999);
    await pingRecent(db, { ...env, CHICKPEA_TENANCY: 'installation' }, now + 60_000);
    assert.deepEqual(calls, []);
    await pingRecent(db, env, now + 60_000);
    await pingRecent(db, env, now + 80_000);
    assert.deepEqual(calls, keys.slice(1, 5));
    calls.length = 0;
    db.run('UPDATE turn_jobs SET delivered = 0 WHERE id = ?', lane.jobs[1]!.id);
    db.run('UPDATE turn_jobs SET stop_notice_at = ? WHERE id = ?', now, lane.jobs[2]!.id);
    db.run('UPDATE config_agent_thread_routes SET owner_incarnation = 2 WHERE thread_ts = ?', lane.jobs[3]!.turn.threadTs);
    await pingRecent(db, env, now + 120_000);
    assert.deepEqual(calls, [keys[4]]);
    calls.length = 0;
    settled(db, env, lane.jobs[4]!.id, now + 590_000);
    await pingRecent(db, env, now + 600_000);
    assert.deepEqual(calls, []);
  });
});
