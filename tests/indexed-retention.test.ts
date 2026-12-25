import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { opaqueRunRef } from '../src/observability/runtime-latency.ts';
import { SettingsStoreLogic } from '../src/config/settings-store.ts';
import { SnapshotStoreLogic } from '../src/config/snapshot-store.ts';
import { AGENT_ASK_TURN_LIMIT } from '../src/slack/agent-asks.ts';
import { SlackStateLogic } from '../src/slack/claim-store.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import type { StateDb } from '../src/state/state-db.ts';
import { DAY, NOW, recordingDb, turnJob } from './fixtures/state-db/maintenance.ts';
import previousSchema from './fixtures/state-db/retention-schema.json' with { type: 'json' };
import { PREVIOUS_RELEASE_FIXTURE, restoreStorage } from './helpers/config-storage.ts';

const key = `agent_${'0'.repeat(40)}`;
const ttl = 2 * 3600_000;
const old = NOW - ttl;
const inactive = NOW - 30 * DAY;
const active = 20 * 60_000;
const prefixes = ['slack_lists.writes.v1:', 'slack_group_dm.v1:', 'slack_channel_create.v1:'];

// Frozen before the indexes. Exercise the original scans on the original schema.
function originalTurns(db: StateDb) {
  db.run(`UPDATE turn_jobs SET status = 'recovery_required', recovery_reason = 'nonterminal_retention_backstop'
    WHERE delivered = 0 AND enqueued_at < ? AND status != 'recovery_required'`, inactive);
  db.run('DELETE FROM slack_agent_bindings WHERE updated_at < ?', inactive);
  db.run('DELETE FROM slack_turn_inputs WHERE staged_at < ?', old);
  const cutoff = old;
  const ages = [cutoff];
  const expiredTerminalPredicate = `WHERE enqueued_at < ?
       AND (
         (delivered = 1 AND progress_json NOT LIKE '%"cleanup":"pending"%')
         OR (delivered = 0 AND status = 'recovery_required' AND recovery_reason = 'operator_cancelled'
           AND (flue_settlement_json IS NOT NULL OR dispatch_receipt_json IS NULL))
       )
       AND id NOT IN (
         SELECT retained_id FROM (
           SELECT prior.id AS retained_id, ROW_NUMBER() OVER (
             PARTITION BY json_extract(prior.runtime_plan_json, '$.conversation.continuityKey'),
               json_extract(prior.runtime_plan_json, '$.actorMembershipId'),
               json_extract(prior.runtime_plan_json, '$.agentId')
             ORDER BY CAST(json_extract(prior.turn_json, '$.messageTs') AS REAL) DESC
           ) AS position
           FROM slack_agent_bindings b JOIN turn_jobs prior
             ON json_extract(prior.runtime_plan_json, '$.conversation.continuityKey') = b.continuity_key
           WHERE prior.runtime_plan_json IS NOT NULL AND prior.dispatch_receipt_json IS NOT NULL
         ) WHERE position = 1
       )`;
  const keys = prefixes.map(() => `SELECT ? || id FROM turn_jobs ${expiredTerminalPredicate}`).join(' UNION ALL ');
  db.run(`DELETE FROM app_settings WHERE key IN (${keys})`, ...prefixes.flatMap(prefix => [prefix, ...ages]));
  db.run(`DELETE FROM turn_jobs ${expiredTerminalPredicate}`, ...ages);
}

function originalClaims(db: StateDb) {
  db.run(`DELETE FROM slack_claims WHERE claimed_at < ? AND NOT EXISTS (
    SELECT 1 FROM turn_jobs WHERE (turn_jobs.evt_key = slack_claims.key OR
      turn_jobs.msg_key = slack_claims.key OR 'decision:' || turn_jobs.msg_key = slack_claims.key)
    AND (turn_jobs.delivered = 0 OR turn_jobs.progress_json LIKE '%"cleanup":"pending"%'))`, old);
  db.run('DELETE FROM slack_threads WHERE started_at < ?', inactive);
  db.run('DELETE FROM slack_active_work WHERE updated_at + COALESCE(ttl_ms, ?) < ?', active, NOW);
  db.run('INSERT OR IGNORE INTO slack_claims (key, claimed_at) VALUES (?, ?)', 'new', NOW);
}

function install(db: StateDb) {
  const clock = () => NOW;
  return {
    claims: new SlackStateLogic(db, clock),
    turns: new TurnJobStoreLogic(db, clock),
    snapshots: new SnapshotStoreLogic(db, clock),
  };
}

const tables = ['turn_jobs', 'slack_claims', 'slack_threads', 'slack_active_work',
  'slack_agent_bindings', 'slack_turn_inputs', 'agent_snapshots', 'app_settings'];
function rows(db: StateDb) {
  return tables.map(table => db.all(`SELECT rowid, * FROM ${table} ORDER BY rowid`));
}

function populate(db: StateDb, seed: number) {
  function pick(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * n / 2 ** 32);
  }
  for (let i = 0; i < 6; i++) {
    db.run('INSERT INTO slack_agent_bindings VALUES (?, ?, ?, ?, NULL)', 'c' + i, 'i', 'uid', inactive + i % 3 - 1);
  }
  for (let i = 0; i < 72; i++) {
    const id = 'job' + i;
    const delta = i % 3 - 1;
    // Mix ordinary and cleanup-owing deliveries, three cancellation states,
    // stale work, pending answers, guests and dispatched context.
    const kind = i % 11;
    const cancelled = kind >= 2 && kind <= 4;
    const pending = kind === 5 || kind === 6;
    const thread = 't' + Math.floor(i / 11);
    const guest = kind === 7 || kind === 8;
    const turn = { messageTs: String(pick(9)), ...(guest || kind === 6 ? { agentAsk: {
      originMessageTs: kind === 8 ? 'no-hand-back' : thread, ...(guest ? { threadOwnerAgentId: 'a' } : { handedBack: true }),
    } } : {}) };
    const plan = { conversation: { continuityKey: 'c' + pick(7) }, actorMembershipId: 'm' + pick(2), agentId: 'a' + pick(2) };
    const age = kind === 5 ? inactive + delta : guest ? old - 1 : old + delta;
    db.run(`INSERT INTO turn_jobs (id, evt_key, msg_key, turn_json, assignment_json, thread_key, enqueued_at,
      delivered, status, progress_json, recovery_reason, dispatch_receipt_json, flue_settlement_json, runtime_plan_json)
      VALUES (?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, 'evt:' + id, 'msg:' + id, JSON.stringify(turn), thread, age, pending || cancelled ? 0 : 1,
    cancelled ? 'recovery_required' : pending ? 'pending' : 'done', kind === 1 ? '{"cleanup":"pending"}' : '{}',
    cancelled ? 'operator_cancelled' : null, kind === 2 || kind === 0 ? null : '{}',
    kind === 4 || guest ? JSON.stringify({ settledAt: old + delta }) : null,
    kind >= 9 || kind === 0 ? JSON.stringify(plan) : null);
    for (const prefix of prefixes) db.run('INSERT INTO app_settings VALUES (?, ?, ?)', prefix + id, 'v', NOW);
    for (const prefix of ['evt:', 'msg:', 'decision:msg:']) {
      db.run('INSERT INTO slack_claims VALUES (?, ?)', prefix + id, old + pick(3) - 1);
    }
    db.run('INSERT INTO slack_threads VALUES (?, ?)', id, inactive + delta);
    const duration = i % 2 ? 160 * 60_000 : null;
    db.run('INSERT INTO slack_active_work VALUES (?, ?, ?, ?)', id, 'g', NOW - (duration ?? active) + delta, duration);
    db.run('INSERT INTO slack_turn_inputs VALUES (?, ?, ?)', id, '{}', old + delta);
    db.run("INSERT INTO agent_snapshots VALUES (?, '{}', 'h', ?, 3, 'a', ?)", id, NOW, i % 5 ? inactive + delta : null);
  }
  // A live binding with tied old dispatches, plus another actor whose
  // latest dispatch is recent. The latter must still outrank its old row.
  for (const [id, actor, age, ts] of [
    ['tie1', 'first', old - 2, '1'], ['tie2', 'first', old - 1, '1'],
    ['older', 'second', old - 1, '1'], ['newer', 'second', old + 1, '2'],
  ] as const) {
    const plan = { conversation: { continuityKey: 'c1' }, actorMembershipId: actor, agentId: 'a' };
    db.run(`INSERT INTO turn_jobs (id, evt_key, msg_key, turn_json, assignment_json, enqueued_at,
      delivered, status, dispatch_receipt_json, runtime_plan_json) VALUES (?, ?, ?, ?, '{}', ?, 1, 'done', '{}', ?)`,
    id, id, id, JSON.stringify({ messageTs: ts }), age, JSON.stringify(plan));
    for (const prefix of prefixes) db.run('INSERT INTO app_settings VALUES (?, ?, ?)', prefix + id, 'v', NOW);
  }
  for (const prefix of prefixes) db.run('INSERT INTO app_settings VALUES (?, ?, ?)', prefix + 'missing', 'v', NOW);
}

const release = JSON.parse(readFileSync(PREVIOUS_RELEASE_FIXTURE, 'utf8'));
function database(previous: boolean, upgrade: boolean, seed: number) {
  const db = openStateDb(':memory:');
  if (upgrade) restoreStorage(db, release);
  else new SettingsStoreLogic(db);
  // DDL from cfae1213's populated maintenance fixture, before any new index.
  if (previous || upgrade) for (const sql of previousSchema) db.exec(sql);
  else install(db);
  populate(db, seed);
  return db;
}

for (const upgrade of [false, true]) {
  test(`indexed retention matches all original rows after each pass, upgrade=${upgrade}`, () => {
    for (let seed = 1; seed <= 32; seed++) {
      const before = database(true, upgrade, seed);
      const after = database(false, upgrade, seed);
      try {
        const check = (phase: string) => assert.deepEqual(rows(after), rows(before), `${phase}, seed ${seed}`);
        check('before install');
        const stores = install(after);
        check('installed');
        originalClaims(before);
        stores.claims.claim('new');
        check('claims');
        before.run('DELETE FROM agent_snapshots WHERE last_activity_at IS NULL OR last_activity_at < ?', inactive);
        stores.snapshots.listLiveRootsByAgent('a');
        check('snapshots');
        originalTurns(before);
        stores.turns.getAgentBinding(key);
        check('turns');
      } finally {
        before.close();
        after.close();
      }
    }
  });
}

test('every retention write seeks its candidates, including all three claim forms and receipt prefixes', () => {
  const db = database(false, true, 19);
  try {
    const trace = recordingDb(db);
    const stores = install(trace.db);
    trace.statements.length = 0;
    stores.claims.claim('new');
    stores.snapshots.listLiveRootsByAgent('a');
    stores.turns.getAgentBinding(key);
    const indexes: Record<string, string[]> = {
      slack_claims: ['slack_claims_age_idx', 'turn_jobs_event_idx', 'turn_jobs_message_idx', 'turn_jobs_decision_idx'],
      slack_threads: ['slack_threads_age_idx'],
      slack_active_work: ['slack_work_expiry_idx'],
      agent_snapshots: ['agent_snapshots_age_idx'],
      slack_agent_bindings: ['slack_bindings_age_idx'],
      slack_turn_inputs: ['slack_inputs_age_idx'],
      recovery: ['turn_jobs_age_idx'],
      turn_jobs: ['turn_jobs_age_idx', 'turn_jobs_actor_context_idx'],
      app_settings: ['sqlite_autoindex_app_settings_1', 'turn_jobs_age_idx', 'turn_jobs_actor_context_idx'],
    };
    for (const { sql, params } of trace.statements) {
      const table = sql.startsWith('UPDATE turn_jobs') ? 'recovery' : /^DELETE FROM (\w+)/.exec(sql)?.[1];
      if (!table) continue;
      const plan = db.all('EXPLAIN QUERY PLAN ' + sql, ...params).map(r => String(r.detail)).join('\n');
      assert.doesNotMatch(plan, /SCAN (?:turn_jobs|app_settings|slack_\w+|agent_snapshots|prior|answer|b)\b/);
      for (const name of indexes[table]!) assert.match(plan, new RegExp('SEARCH .*INDEX ' + name + ' '));
      delete indexes[table];
    }
    assert.deepEqual(indexes, {});
  } finally {
    db.close();
  }
});

test('a binding read eleven seconds after the last sweep frees the eighth ask slot', () => {
  const db = openStateDb(':memory:');
  let at = NOW;
  try {
    const jobs = new TurnJobStoreLogic(db, () => at);
    const claims = new SlackStateLogic(db, () => at);
    const originMessageTs = '1800000000.000001';
    function ask(i: number) {
      const job = turnJob('ask' + i);
      job.turn.agentAsk = { originMessageTs, fromAgentId: 'agent_b', fromAgentName: 'B' };
      job.turn.messageTs = (1800000000 + i) + '.000001';
      return job;
    }
    for (let i = 1; i <= AGENT_ASK_TURN_LIMIT; i++) {
      if (i === 2) at += 30_000;
      const job = ask(i);
      jobs.enqueue(job);
      jobs.markDelivered(job.id);
    }
    const next = ask(9);
    at = NOW + ttl - 10_000;
    jobs.getAgentBinding(key);
    assert.equal(jobs.countAgentAskTurns(next, originMessageTs), 8);
    at += 11_000;
    jobs.getAgentBinding(key);
    assert.equal(jobs.countAgentAskTurns(next, originMessageTs), 7);
    const result = claims.admitCanonical({
      evtKey: next.evtKey, msgKey: next.msgKey, turnJob: next, threadKey: 'T_TEST:C_TEST:' + originMessageTs,
      agentAskLimit: AGENT_ASK_TURN_LIMIT, admission: {} as never,
    }, { admitShadowRunInTransaction: () => ({ run: { executionAuthority: 'legacy' } }) } as never, jobs);
    assert.ok('admission' in result);
    assert.equal(jobs.runnerView(next.id).status, 'pending');
  } finally { db.close(); }
});

test('retention and a deferred welcome report each newly ended job once, by its own Run', t => {
  const errors = t.mock.method(console, 'error', () => {});
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  let at = NOW;
  const jobs = new TurnJobStoreLogic(db, () => at);
  for (const id of ['welcome', 'stale', 'older', 'answered']) {
    jobs.enqueue({ ...turnJob(id), runId: 'canary_' + id });
    jobs.recordAttempt(id, 2);
  }
  jobs.markDelivered('answered');
  jobs.markError('welcome', 'welcome');
  jobs.markError('welcome', 'welcome');
  at += 32 * DAY;
  jobs.getAgentBinding(key);
  jobs.getAgentBinding(key);
  const lines = errors.mock.calls.map(c => c.arguments[0]).filter(line => line?.event === 'run.failed');
  assert.doesNotMatch(JSON.stringify(lines), /canary/);
  assert.deepEqual(lines.map(l => [l.runRef, l.attempt, l.stage, l.cause, l.notice]).sort(), [
    [opaqueRunRef('canary_welcome'), 2, 'delivery', 'delivery_failed', 'unknown'],
    [opaqueRunRef('canary_stale'), 2, 'storage', 'deadline_exceeded', 'unknown'],
    [opaqueRunRef('canary_older'), 2, 'storage', 'deadline_exceeded', 'unknown'],
  ].sort());
});
